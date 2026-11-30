import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const program = 'node candidate-evidence/verify.mjs <JDK25 java> <platform jar> <platform worktree> [--selection-recovery-only]';
if (process.argv.includes('--help')) {
    console.log(program);
    process.exit(0);
}
const [java, jarFile, platformRoot] = process.argv.slice(2);
const selectionRecoveryOnly = process.argv.includes('--selection-recovery-only');
if (!java || !jarFile || !platformRoot) throw Error(program);

const exec = promisify(execFile);
const platform = resolve(platformRoot);
const jar = resolve(jarFile);
const plugin = join(platform, 'plugins/tianta-development/scripts');
const entry = join(plugin, 'task-execution.mjs');
const load = name => import(pathToFileURL(join(plugin, name + '.mjs')).href);
const { command, recover, retry, start, sync, reconcile, privateState } = await load('execution-core');
const { connect } = await load('mcp-client');
const { prepareWorkspace, workspaceBinding } = await load('task-workspace');
const { integrate } = await load('task-integration');
const { publishTask } = await load('task-publication');
const { reviewBriefing } = await load('review-intake');
const git = async (cwd, ...args) =>
    (await exec('git', ['-c', 'safe.directory=' + cwd, ...args], { cwd, windowsHide: true })).stdout.trim();

const directory = await mkdtemp(join(tmpdir(), 'tev-'));
const work = join(directory, 'w');
const project = join(directory, 'p');
const front = join(platform, 'frontend/dist');
const session = process.env.CODEX_THREAD_ID || 'isolated-candidate-evidence';
const token = randomBytes(32).toString('hex');
const authPath = join(directory, 'auth.json');
const repositories = [];
const repositoryIds = ['platform', 'scripts'];
let child, log, passed = false;

async function disposableRemote(id) {
    const checkout = join(work, id);
    const remote = join(directory, id + '.git');
    await mkdir(checkout, { recursive: true });
    await git(directory, 'init', '--bare', remote);
    await git(checkout, 'init', '-b', 'main');
    await git(checkout, 'config', 'user.name', 'Evidence Fixture');
    await git(checkout, 'config', 'user.email', 'evidence-fixture@example.invalid');
    await writeFile(join(checkout, 'baseline.txt'), id);
    await git(checkout, 'add', 'baseline.txt');
    await git(checkout, 'commit', '-m', 'fixture baseline');
    await git(checkout, 'remote', 'add', 'origin', remote);
    await git(checkout, 'push', 'origin', 'main');
    return { id, name: id, remoteUrl: remote, defaultBranch: 'main', description: '仅本机临时 Git 远端' };
}

function evidence(title, code, result = 'passed') {
    const ran = result === 'passed' || result === 'failed';
    return { kind: 'test', result, title, repositories: code,
        ...(ran && { command: 'git diff --check', exitCode: result === 'passed' ? 0 : 1 }),
        report: '隔离测试记录。按两仓准确提交复核，原结果仅用于此场景。',
        testBindingIds: [], executorRef: session };
}

function codeIds(list) {
    return list.map(row => row.id).sort();
}

async function assertBrowser(client, origin, task, candidate, linkedId, unreadableId, excludedId) {
    const require = createRequire(join(platform, 'frontend/package.json'));
    const { chromium } = require('playwright');
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
        for (const width of [1280, 390]) {
            const context = await browser.newContext({ viewport: { width, height: 900 } });
            try {
                const opened = await client.call('task.open', { taskId: task });
                const ticket = opened.pagePath.match(/[?&]readTicket=([^&#]+)/)?.[1];
                assert(ticket, '隔离实例需要一次性浏览器阅读票据');
                const exchange = await context.request.post(origin + '/api/documents/read-session', {
                    headers: { Origin: origin }, data: { ticket: decodeURIComponent(ticket) },
                });
                assert.equal(exchange.status(), 200);
                const page = await context.newPage();
                const loaded = page.waitForResponse(response =>
                    new URL(response.url()).pathname === '/api/execution/acceptance-context' &&
                    response.request().postDataJSON()?.candidateId === candidate);
                await page.goto(origin + '/#/tasks/' + task + '?candidateId=' + candidate);
                const response = await loaded;
                assert.equal(response.status(), 200);
                const projected = (await response.json()).data;
                assert.equal(projected.candidateId, candidate);
                assert(projected.handover.validationSources.some(row => row.id === linkedId));
                assert.deepEqual(codeIds(projected.handover.evidenceAvailability.unlinked), [excludedId]);
                assert.deepEqual(codeIds(projected.handover.evidenceAvailability.unreadable), [unreadableId]);
                async function expand(label) {
                    const visible = page.locator('summary').filter({ hasText: label });
                    await visible.click();
                    return visible.locator('..');
                }
                const linked = await expand('已关联的验证记录');
                const failed = linked.locator('li').filter({ hasText: linkedId }).first();
                await failed.getByText(linkedId, { exact: true }).waitFor();
                assert.match(await failed.innerText(), /失败/);
                const unlinked = await expand('匹配但未关联的证据');
                await unlinked.getByText(excludedId, { exact: true }).waitFor();
                const unreadable = await expand('已关联但原件不可读');
                await unreadable.getByText(unreadableId, { exact: true }).waitFor();
                await failed.getByRole('button', { name: '读取原记录与复跑命令' }).click();
                await page.getByText('git diff --check', { exact: true }).waitFor();
                assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
            } finally {
                await context.close();
            }
        }
    } finally {
        await browser.close();
    }
}

async function verify() {
    await readFile(join(front, 'index.html'));
    for (const id of repositoryIds) repositories.push(await disposableRemote(id));
    const seed = JSON.parse(await readFile(join(platform, 'config/project-seed.example.json'), 'utf8'));
    const seedPath = join(directory, 'seed.json');
    await writeFile(seedPath, JSON.stringify({ ...seed, code: 'ISOLATED-EVIDENCE', name: '候选验证证据隔离回归', repositories }));
    await exec(java, ['-jar', jar, 'project-init', project, seedPath], { timeout: 60_000, windowsHide: true });
    const { projectId } = JSON.parse(await readFile(join(project, 'project.json'), 'utf8'));
    await writeFile(authPath, JSON.stringify([{ actorId: 'owner', tokenSha256: createHash('sha256').update(token).digest('hex') }]));
    await writeFile(join(directory, 'fixture-token'), token);

    const portReservation = createServer();
    portReservation.listen(0, '127.0.0.1');
    await once(portReservation, 'listening');
    const { port } = portReservation.address();
    await new Promise((done, reject) => portReservation.close(error => error ? reject(error) : done()));
    const origin = 'http://127.0.0.1:' + port;
    const url = origin + '/mcp';
    await mkdir(join(work, '.development'), { recursive: true });
    await writeFile(join(work, '.development/project.json'), JSON.stringify({
        schemaVersion: 1, projectId, mcp: { url }, review: { webUrl: origin + '/' },
    }));
    await writeFile(join(work, '.development/local.json'), JSON.stringify({ projectId, url, tokenFile: '../fixture-token' }));
    log = createWriteStream(join(directory, 'server.log'));
    child = spawn(java, ['-jar', jar, '--platform.project.directory=' + project, '--platform.auth-file=' + authPath,
        '--server.port=' + port, '--server.address=127.0.0.1',
        '--spring.web.resources.static-locations=' + pathToFileURL(front).href + '/'],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    for (let attempt = 0; ; attempt++) {
        assert(attempt < 90 && child.exitCode === null, '隔离实例未就绪');
        if (await fetch(origin + '/api/auth/context', { signal: AbortSignal.timeout(1000) }).then(r => r.ok, () => false)) break;
        await delay(500);
    }
    const client = await connect(work);
    assert.equal((await client.call('project.overview', {})).projectId, projectId);

    async function createTask(label, ids = repositoryIds, parentTaskId, nodeKind = 'execution') {
        const created = await client.call('execution.prepare', {
            requestKey: randomUUID(), nodeKind, parentTaskId, expectedVersion: 0,
            brief: { code: 'TASK-EVIDENCE-' + label, title: '隔离验证 ' + label, kind: 'development',
                moduleId: 'core', ownerId: 'owner', goal: '核对准确候选引用', criteria: ['核对实际候选证据'],
                inputs: [], repositoryIds: ids, dependencies: [], requiresTests: true, reviewOnly: false },
        });
        const task = created.taskId;
        await start(work, task, session, 'inline');
        const binding = await prepareWorkspace(work, task, { repositories: ids.map(repositoryId =>
            ({ repositoryId, mode: 'worktree', branch: 'codex/evidence-' + label.toLowerCase() })) });
        if (nodeKind !== 'delivery') {
            for (const repo of binding.repositories) {
                const path = resolve(work, repo.path);
                await writeFile(join(path, 'observed.txt'), label + ':' + repo.repositoryId);
                await git(path, 'add', 'observed.txt');
                await git(path, 'commit', '-m', label);
            }
        }
        return task;
    }

    async function integratedCode(task) {
        const integrated = await integrate(work, task);
        return integrated.repositories.map(repo => ({ repositoryId: repo.repositoryId,
            baseCommit: repo.targetCommit, headCommit: repo.headCommit, dirty: false, workspaceHint: repo.path }));
    }

    async function memberCode(task) {
        const binding = await workspaceBinding(work, task, projectId);
        const code = [];
        for (const repo of binding.repositories) code.push({ repositoryId: repo.repositoryId,
            baseCommit: repo.baseCommit, headCommit: await git(resolve(work, repo.path), 'rev-parse', 'HEAD'),
            dirty: false, workspaceHint: repo.path });
        return code;
    }

    async function record(task, title, code, result) {
        return (await command(work, task, 'evidence', { evidence: evidence(title, code, result) })).objectId;
    }

    async function cli(task, action, body) {
        const args = [entry, action, work, task];
        if (body) {
            const bodyFile = randomUUID() + '.json';
            await writeFile(join(work, bodyFile), JSON.stringify(body));
            args.push(bodyFile);
        }
        const response = await exec(process.execPath, args, { cwd: work, windowsHide: true, timeout: 120_000 });
        return JSON.parse(response.stdout);
    }

    const submitBody = (code, extra) => ({ repositories: code, summary: '记录双仓隔离验证范围', ...extra });
    const fixed = (task, submission, code, extra) => cli(task, 'candidate', { submissionIds: [submission.objectId],
        integratedRepositories: code, summary: '准确双仓隔离候选', ...extra });

    async function read(taskId, candidateId, refresh = true) {
        const query = { taskId, candidateId, refresh };
        const projected = await client.call('execution.acceptance-context', query);
        const response = await fetch(origin + '/api/execution/acceptance-context', {
            method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
            body: JSON.stringify(query),
        });
        assert.equal(response.status, 200);
        assert.deepEqual((await response.json()).data, projected);
        return projected;
    }

    async function checkSelectionRecovery() {
        async function recoverFromFreshLocalState(task, submitted) {
            const prior = join(work, '.development/.execution-private', task + '.json');
            await rename(prior, join(directory, task + '.previous-controller.json'));
            assert.equal(await privateState(work, task), null);
            const recovery = await recover(work, task, { sessionId: session, reason: '隔离验证中模拟换机并授权恢复原轮次' });
            assert.equal(recovery.executionId, submitted.executionId);
            assert.equal(recovery.generation, submitted.generation + 1);
            assert.equal((await privateState(work, task)).submissionEvidence, undefined);
        }

        async function rawSubmit(task, code, extra) {
            const local = await privateState(work, task);
            return client.call('execution.submit', {
                ...submitBody(code, extra), requestKey: randomUUID(),
                lease: { taskId: task, executionId: local.receipt.executionId,
                    generation: local.receipt.generation, expectedVersion: local.receipt.version,
                    sessionId: local.sessionId, controllerSecret: local.controllerSecret },
            });
        }

        async function checkCandidate(task, candidate, attached, unlinked) {
            const facts = await read(task, candidate.objectId);
            assert.deepEqual(codeIds(facts.evidence), attached.toSorted());
            assert.deepEqual(codeIds(facts.handover.validationSources), attached.toSorted());
            assert.deepEqual(codeIds(facts.handover.evidenceAvailability.unlinked), unlinked.toSorted());
            const taskContext = await client.call('execution.context', { taskId: task, limit: 1 });
            const reviews = await client.call('execution.reviews', { taskId: task, candidateId: candidate.objectId });
            const briefing = await reviewBriefing(client, taskContext, reviews, facts);
            assert.deepEqual(briefing.scope.validationSources, facts.handover.validationSources);
            assert.deepEqual(briefing.scope.evidenceAvailability, facts.handover.evidenceAvailability);
        }

        const explicit = await createTask('MOVED-EMPTY');
        const explicitCode = await integratedCode(explicit);
        const omitted = await record(explicit, '换机后仍须保持明确空选', explicitCode);
        const emptySubmission = await cli(explicit, 'submit', submitBody(explicitCode, { evidenceIds: [] }));
        assert.deepEqual(emptySubmission.attachedEvidenceIds, []);
        await recoverFromFreshLocalState(explicit, emptySubmission);
        const emptyCandidate = await fixed(explicit, emptySubmission, explicitCode);
        assert.deepEqual(emptyCandidate.attachedEvidenceIds, []);
        await checkCandidate(explicit, emptyCandidate, [], [omitted]);

        const exclusion = await createTask('MOVED-EXCLUSION');
        const exclusionCode = await integratedCode(exclusion);
        const excluded = await record(exclusion, '换机后仍须明确排除', exclusionCode, 'failed');
        const retained = await record(exclusion, '提交已带入的准确验证记录', exclusionCode);
        const originals = [];
        const dropResponse = async root => {
            const live = await connect(root);
            return { ...live, call: async (name, args) => {
                const result = await live.call(name, args);
                if (name === 'execution.submit') {
                    originals.push(createHash('sha256').update(JSON.stringify(args)).digest('hex'));
                    if (originals.length === 1) throw Error('模拟提交实际写入后丢失响应');
                }
                return result;
            } };
        };
        await assert.rejects(command(work, exclusion, 'submit',
            submitBody(exclusionCode, { excludeEvidenceIds: [excluded] }), dropResponse), /模拟提交实际写入后丢失响应/);
        const filtered = await retry(work, exclusion, dropResponse);
        assert.equal(originals.length, 2);
        assert.equal(originals[0], originals[1]);
        assert.deepEqual(filtered.attachedEvidenceIds, [retained]);
        await recoverFromFreshLocalState(exclusion, filtered);
        const filteredCandidate = await fixed(exclusion, filtered, exclusionCode);
        assert.deepEqual(filteredCandidate.attachedEvidenceIds, []);
        await checkCandidate(exclusion, filteredCandidate, [retained], [excluded]);

        const legacy = await createTask('MOVED-LEGACY');
        const legacyCode = await integratedCode(legacy);
        const match = await record(legacy, '旧入口明确省略附件引用', legacyCode);
        const legacySubmission = await rawSubmit(legacy, legacyCode);
        await recoverFromFreshLocalState(legacy, legacySubmission);
        const legacyCandidate = await fixed(legacy, legacySubmission, legacyCode);
        assert.deepEqual(legacyCandidate.attachedEvidenceIds, [match]);
        await checkCandidate(legacy, legacyCandidate, [match], []);

        const unknown = await createTask('MOVED-UNKNOWN');
        const unknownCode = await integratedCode(unknown);
        const uncertain = await record(unknown, '原提交只有空列表，没有保存选择方式', unknownCode);
        const unknownSubmission = await rawSubmit(unknown, unknownCode, { evidenceIds: [] });
        await recoverFromFreshLocalState(unknown, unknownSubmission);
        const before = await client.call('execution.context', { taskId: unknown, limit: 1 });
        await assert.rejects(fixed(unknown, unknownSubmission, unknownCode), error =>
            /无法恢复.*原证据选择/.test(error.stderr) &&
            error.stderr.includes('integrationEvidenceIds') && error.stderr.includes(uncertain));
        const unchanged = await client.call('execution.context', { taskId: unknown, limit: 1 });
        assert.equal(unchanged.task.version, before.task.version);
        assert.equal((await privateState(work, unknown)).pending, null);
        const chosen = await fixed(unknown, unknownSubmission, unknownCode, { integrationEvidenceIds: [] });
        assert.deepEqual(chosen.attachedEvidenceIds, []);
        await checkCandidate(unknown, chosen, [], [uncertain]);
    }

    await checkSelectionRecovery();
    if (selectionRecoveryOnly) {
        console.log(JSON.stringify({ cases: ['TC-TASK-88', 'TC-TASK-89', 'TC-TASK-90'],
            scope: '换机后准确证据选择差异',
            checks: ['明确空选', '显式排除及提交原键重试', '旧入口省略恢复后默认匹配', '原意图不明时发送前停下并接受明确空选',
                '候选回执', 'Review 简报', 'HTTP与MCP验收上下文'] }));
        return;
    }

    const task = await createTask('MIXED');
    const firstCode = await integratedCode(task);
    const old = await record(task, '前一轮的同一两仓', firstCode);
    await cli(task, 'submit', submitBody(firstCode, { evidenceIds: [] }));
    await start(work, task, session, 'inline');
    const code = await integratedCode(task);
    assert.deepEqual(code.map(repo => repo.headCommit), firstCode.map(repo => repo.headCommit));
    const pass = await record(task, '失联恢复后可见的两仓记录', code);
    const uppercase = code.toReversed().map(repo =>
        ({ ...repo, baseCommit: repo.baseCommit.toUpperCase(), headCommit: repo.headCommit.toUpperCase() }));
    const fail = await record(task, '当前两仓失败观测', uppercase, 'failed');
    const blocked = await record(task, '当前两仓受阻观测', code, 'blocked');
    const unreadable = await record(task, '当前两仓尚未运行', code, 'not_run');
    const excluded = await record(task, '显式排除的两仓记录', code);
    const single = await record(task, '只登记一个仓库', [code[0]]);
    const mismatch = await record(task, '单仓 SHA 不一致', [code[0], { ...code[1], headCommit: code[1].baseCommit }]);
    const dirty = await record(task, '脏工作区受阻', [{ ...code[0], dirty: true }, code[1]], 'blocked');
    const writes = [];
    let lose = true;
    const connection = async root => {
        const live = await connect(root);
        return { ...live, call: async (name, args) => {
            const result = await live.call(name, args);
            if (name === 'execution.submit') {
                writes.push(args);
                if (lose) {
                    lose = false;
                    throw Error('模拟服务实际写入后响应丢失');
                }
            }
            return result;
        } };
    };
    await assert.rejects(command(work, task, 'submit', submitBody(code, { excludeEvidenceIds: [excluded] }), connection), /响应丢失/);
    const submitted = await retry(work, task, connection);
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[0], writes[1]);
    assert.deepEqual(submitted.attachedEvidenceIds.toSorted(), [pass, fail, blocked, unreadable].sort());
    for (const id of [old, single, mismatch, dirty, excluded]) assert(!submitted.attachedEvidenceIds.includes(id));

    const recoverBody = { sessionId: session, reason: '隔离环境模拟人员授权恢复控制' };
    const recoverWrites = [];
    const recoveringConnection = async root => {
        const live = await connect(root);
        return { ...live, call: async (name, args) => {
            const result = await live.call(name, args);
            if (name === 'execution.recover') {
                recoverWrites.push(createHash('sha256').update(JSON.stringify(args)).digest('hex'));
                if (recoverWrites.length === 1) throw Error('模拟恢复控制实际写入后响应丢失');
            }
            return result;
        } };
    };
    await assert.rejects(recover(work, task, recoverBody, recoveringConnection), /恢复控制实际写入后响应丢失/);
    const recovered = await retry(work, task, recoveringConnection);
    assert.equal(recoverWrites.length, 2);
    assert.equal(recoverWrites[0], recoverWrites[1]);
    assert.equal(recovered.executionId, submitted.executionId);
    assert.equal(recovered.generation, submitted.generation + 1);

    const candidate = await fixed(task, submitted, code);
    assert.deepEqual(candidate.attachedEvidenceIds, []);
    let facts = await read(task, candidate.objectId);
    assert.deepEqual(codeIds(facts.evidence), [pass, fail, blocked, unreadable].sort());
    assert.deepEqual(facts.evidence.map(row => row.result).sort(), ['blocked', 'failed', 'not_run', 'passed']);
    assert.deepEqual(codeIds(facts.handover.evidenceAvailability.unlinked), [excluded]);
    assert.equal(facts.handover.validationSources.find(row => row.id === fail).rerunCommandAvailable, true);
    const context = await client.call('execution.context', { taskId: task, limit: 1 });
    const reviews = await client.call('execution.reviews', { taskId: task, candidateId: candidate.objectId });
    const briefing = await reviewBriefing(client, context, reviews, facts);
    assert.deepEqual(briefing.scope.validationSources, facts.handover.validationSources);
    assert.deepEqual(briefing.scope.evidenceAvailability, facts.handover.evidenceAvailability);

    const empty = await createTask('EMPTY');
    const emptyCode = await integratedCode(empty);
    const emptySubmit = await cli(empty, 'submit', submitBody(emptyCode));
    assert.deepEqual(emptySubmit.attachedEvidenceIds, []);
    const emptyCandidate = await fixed(empty, emptySubmit, emptyCode);
    const emptyFacts = await read(empty, emptyCandidate.objectId);
    assert(emptyFacts.handover.evidenceAvailability.noRegistration);

    const chosen = await createTask('SELECTION');
    const chosenCode = await integratedCode(chosen);
    const explicitlySelected = await record(chosen, '候选显式选择', chosenCode);
    const keptOut = await record(chosen, '空列表和显式选择保留的原记录', chosenCode);
    const chosenSubmit = await cli(chosen, 'submit', submitBody(chosenCode, { evidenceIds: [] }));
    assert.deepEqual(chosenSubmit.attachedEvidenceIds, []);
    const chosenCandidate = await fixed(chosen, chosenSubmit, chosenCode,
        { integrationEvidenceIds: [explicitlySelected, keptOut], excludeIntegrationEvidenceIds: [keptOut] });
    assert.deepEqual(chosenCandidate.attachedEvidenceIds, [explicitlySelected]);
    assert.deepEqual(codeIds((await read(chosen, chosenCandidate.objectId)).evidence), [explicitlySelected]);

    const recoveredEmpty = await createTask('RECOVER-EMPTY');
    const recoveredEmptyCode = await integratedCode(recoveredEmpty);
    const intentionallyUnlinked = await record(recoveredEmpty, '明确空选后保留的原件', recoveredEmptyCode);
    const recoveredEmptySubmit = await cli(recoveredEmpty, 'submit', submitBody(recoveredEmptyCode, { evidenceIds: [] }));
    const emptyRecovery = await recover(work, recoveredEmpty, recoverBody);
    assert.equal(emptyRecovery.executionId, recoveredEmptySubmit.executionId);
    assert.equal(emptyRecovery.generation, recoveredEmptySubmit.generation + 1);
    const recoveredEmptyCandidate = await fixed(recoveredEmpty, recoveredEmptySubmit, recoveredEmptyCode);
    assert.deepEqual(recoveredEmptyCandidate.attachedEvidenceIds, []);
    const recoveredEmptyFacts = await read(recoveredEmpty, recoveredEmptyCandidate.objectId);
    assert.deepEqual(recoveredEmptyFacts.evidence, []);
    assert.deepEqual(codeIds(recoveredEmptyFacts.handover.evidenceAvailability.unlinked), [intentionallyUnlinked]);

    const legacy = await createTask('LEGACY');
    const legacyCode = await integratedCode(legacy);
    const legacyEvidence = await record(legacy, '旧入口已登记但省略证据引用', legacyCode);
    const local = await privateState(work, legacy);
    const legacySubmit = await client.call('execution.submit', {
        ...submitBody(legacyCode), requestKey: randomUUID(),
        lease: { taskId: legacy, executionId: local.receipt.executionId,
            generation: local.receipt.generation, expectedVersion: local.receipt.version,
            sessionId: local.sessionId, controllerSecret: local.controllerSecret },
    });
    await sync(work, legacy);
    await reconcile(work, legacy);
    const legacyCandidate = await fixed(legacy, legacySubmit, legacyCode);
    assert.deepEqual(legacyCandidate.attachedEvidenceIds, [legacyEvidence]);
    assert.deepEqual(codeIds((await read(legacy, legacyCandidate.objectId)).evidence), [legacyEvidence]);

    const group = await createTask('GROUP', repositoryIds, undefined, 'delivery');
    const memberReferences = [];
    const memberSubmissions = [];
    let unlinkedMember;
    for (const id of repositoryIds) {
        const member = await createTask('MEMBER-' + id.toUpperCase(), [id], group);
        const memberRows = await memberCode(member);
        const evidenceId = await record(member, '原成员范围 ' + id, memberRows);
        memberReferences.push({ taskId: member, evidenceId });
        let options;
        if (id === 'scripts') {
            unlinkedMember = await record(member, '成员原提交未关联的准确证据', memberRows);
            options = { excludeEvidenceIds: [unlinkedMember] };
        }
        const submitted = await cli(member, 'submit', submitBody(memberRows, options));
        assert.deepEqual(submitted.attachedEvidenceIds, [evidenceId]);
        memberSubmissions.push(submitted.objectId);
    }
    const groupCode = await integratedCode(group);
    const groupEvidence = await record(group, '父组集成两仓', groupCode);
    const candidateRequests = [];
    let disconnectCandidate = true;
    const groupConnection = async root => {
        const live = await connect(root);
        return { ...live, call: async (name, args) => {
            const response = await live.call(name, args);
            if (name === 'execution.candidate') {
                candidateRequests.push(args);
                if (disconnectCandidate) {
                    disconnectCandidate = false;
                    throw Error('候选已写入但响应丢失');
                }
            }
            return response;
        } };
    };
    await assert.rejects(command(work, group, 'candidate', {
        submissionIds: memberSubmissions, integratedRepositories: groupCode, summary: '父组准确候选',
    }, groupConnection), /候选已写入但响应丢失/);
    const groupContext = await client.call('execution.context', { taskId: group, limit: 1 });
    const later = await client.call('execution.evidence', {
        requestKey: randomUUID(),
        lease: { ...candidateRequests[0].lease, expectedVersion: groupContext.task.version },
        evidence: evidence('候选登记后新增的父组证据', groupCode),
    });
    const groupCandidate = await retry(work, group, groupConnection);
    assert.equal(candidateRequests.length, 2);
    assert.deepEqual(candidateRequests[0], candidateRequests[1]);
    assert.deepEqual(groupCandidate.attachedEvidenceIds, [groupEvidence]);
    const groupFacts = await read(group, groupCandidate.objectId);
    assert.deepEqual(codeIds(groupFacts.evidence), [groupEvidence, ...memberReferences.map(row => row.evidenceId)].sort());
    for (const member of memberReferences)
        assert.equal(groupFacts.evidence.find(row => row.id === member.evidenceId).taskId, member.taskId);
    assert.deepEqual(codeIds(groupFacts.handover.evidenceAvailability.unlinked),
        [later.objectId, unlinkedMember].sort());
    assert.match(groupFacts.handover.evidenceAvailability.nextStep, /成员整改入口开始新轮次/);
    assert.match(groupFacts.handover.evidenceAvailability.nextStep, /integrationEvidenceIds/);

    for (const role of ['requirements', 'quality'])
        await command(work, task, 'review', { candidateId: candidate.objectId, role, verdict: 'passed',
            reviewerRef: 'isolated-' + role, provenance: '仅合成历史验收测试',
            report: '验证历史保留条件的合成 Review。', findings: [] });
    await command(work, task, 'accept', { candidateId: candidate.objectId, userConfirmation: '合成验收记录',
        targets: code.map(repo => ({ repositoryId: repo.repositoryId, headCommit: repo.headCommit, remoteName: 'origin', branch: 'main' })) });
    await publishTask(work, task);
    const before = (await client.call('execution.context', { taskId: task, limit: 1 })).completion;
    assert.equal(before.status, 'done');

    const cached = await read(task, candidate.objectId, false);
    assert.deepEqual(codeIds(cached.evidence), [pass, fail, blocked, unreadable].sort());
    // TC-TASK-90 intentionally simulates a lost original only in the freshly initialized local fixture DB.
    const database = new DatabaseSync(join(project, 'project.sqlite'));
    try {
        const change = database.prepare('UPDATE task_evidence SET payload = ? WHERE id = ?').run('{', unreadable);
        assert.equal(change.changes, 1);
    } finally {
        database.close();
    }
    facts = await read(task, candidate.objectId, false);
    assert.deepEqual(codeIds(facts.handover.evidenceAvailability.unreadable), [unreadable]);
    assert.deepEqual(codeIds(facts.handover.evidenceAvailability.unlinked), [excluded]);
    assert.deepEqual(codeIds(facts.evidence), [pass, fail, blocked].sort());
    assert.match(facts.handover.summaryMarkdown, /Git 发布：有实际回执/);
    assert.deepEqual((await client.call('execution.context', { taskId: task, limit: 1 })).completion, before);
    await assertBrowser(client, origin, task, candidate.objectId, fail, unreadable, excluded);

    console.log(JSON.stringify({ cases: ['TC-TASK-88', 'TC-TASK-89', 'TC-TASK-90'],
        checks: ['换机后准确证据选择及未知选择停点', '双仓完整集合', '单仓错配', '错轮次', '脏工作区', '原键恢复', '控制恢复后保留显式空选和排除', '默认与显式选择',
            '无证据', '旧入口空引用接续', '漏关联', '普通读取识别原件不可读', '父组与成员归属', '成员漏关联接续', '候选重试时新增证据', '历史验收与发布', 'HTTP/MCP/CLI', '桌面和手机'] }));
}

try {
    await verify();
    passed = true;
} finally {
    if (child && child.exitCode === null && child.signalCode === null) {
        const stopped = once(child, 'close');
        child.kill();
        await stopped;
    }
    if (log) {
        const closed = once(log, 'close');
        log.end();
        await closed;
    }
    if (!passed) {
        const lines = await readFile(join(directory, 'server.log'), 'utf8').catch(() => '');
        console.error(lines.split(/\r?\n/).slice(-18).join('\n'));
    }
    assert.equal(dirname(await realpath(directory)), await realpath(tmpdir()));
    await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
}
