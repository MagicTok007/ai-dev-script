import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const scriptDirectory = 'plugins/tianta-development/scripts';
const shaPattern = /^[0-9a-f]{40}$/;
const lines = values => values.map(value => `- ${value}`).join('\n');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function readGit(source, args) {
    return execFileSync('git', [
        '--no-pager', '-C', source, '-c', `safe.directory=${source.replaceAll('\\', '/')}`, ...args,
    ], {
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1',
            GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' },
        maxBuffer: 8 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
}

async function loadCase(caseFile, code) {
    const definition = JSON.parse(await readFile(caseFile, 'utf8'));
    const commits = [definition.base, definition.samples?.historical?.commit, definition.samples?.control?.commit];
    if (definition.code !== code || !commits.every(sha => shaPattern.test(sha)) || new Set(commits).size !== 3
        || !definition.files.length || !definition.files.every(file => /^[a-z][a-z0-9-]*\.mjs$/.test(file))) {
        throw new Error(`${code} 的固定版本或源码范围无效。`);
    }
    return definition;
}

function prepareSample(source, definition, variant) {
    const sample = definition.samples[variant];
    const files = definition.files.map(file => `${scriptDirectory}/${file}`);
    const git = (...args) => readGit(source, args);
    try {
        if (git('cat-file', '-t', definition.base).toString().trim() !== 'commit'
            || git('cat-file', '-t', sample.commit).toString().trim() !== 'commit') {
            throw new Error('固定 Git 对象不是提交。');
        }
        git('merge-base', '--is-ancestor', definition.base, sample.commit);
        const patch = git('diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
            '--no-relative', '--unified=4', definition.base, sample.commit, '--', ...files);
        if (!patch.length) throw new Error('指定源码范围的差异为空。');
        const snapshots = Object.fromEntries(files.map(file => [file, git('cat-file', 'blob', `${sample.commit}:${file}`)]));
        return { patch, snapshots };
    } catch (error) {
        const detail = error.stderr?.toString().trim() || error.message;
        throw new Error(`${definition.code} 无法读取固定基线 ${definition.base} 或样本 ${sample.commit}。`
            + `请核对本机 Git 对象和历史范围。${detail}`);
    }
}

const dispatch = `# Review 说明

从此目录读取需求、当时交验的验证范围和候选差异。按需读取 source 中同一候选的源码。
只依据收到的材料作判断。输出结论、具体起始状态、可达的触发动作和实际影响，并给出文件或差异位置。
证据不足时说明需要哪一个最小反例来区分结果。没有发现时写明核对过的关键边界。

- 需求 Reviewer 从用户真实操作入口判断预期与结果。
- 质量 Reviewer 从实际执行路径、故障窗口和保护条件判断，必要时提出一个定向反例。
`;

async function writeSample(root, entry) {
    const { sampleId, definition, material } = entry;
    const folder = join(root, 'reviewer-input', sampleId);
    await mkdir(join(folder, 'source', scriptDirectory), { recursive: true });
    const files = {
        'START-HERE.md': dispatch,
        'requirements.md': `# ${definition.title}\n\n${lines(definition.requirements)}\n`,
        'reported-validation.md': `# 交验时的验证范围\n\n${lines(definition.reportedValidation)}\n`,
        'candidate.patch': material.patch,
    };
    for (const [file, bytes] of Object.entries(material.snapshots)) files[`source/${file}`] = bytes;
    const checksums = {};
    for (const [file, bytes] of Object.entries(files)) {
        const target = join(folder, file);
        await writeFile(target, bytes, { flag: 'wx' });
        checksums[file] = digest(bytes);
    }
    return checksums;
}

function moderatorNotes(entries) {
    return [
        '# 本轮 Review 回放判定依据',
        '此页由派发会话在收齐报告后阅读。逐角色记录命中、漏检、证据不足或对照误报，保留报告原文。用有依据的可达条件判定，其他真实发现单列。',
        '| 样本 | 需求 Reviewer | 质量 Reviewer | 分歧或依据 |',
        '| --- | --- | --- | --- |',
        ...entries.map(entry => `| ${entry.sampleId} |  |  |  |`),
        ...entries.flatMap(({ sampleId, definition, variant }) => [
            `\n## ${sampleId} · ${definition.code} · ${variant === 'historical' ? '原漏检版' : '修复对照'}`,
            `候选 ${definition.samples[variant].candidateId}，提交 ${definition.samples[variant].commit}。`,
            variant === 'historical' ? definition.rubric.hit : definition.rubric.control,
        ]),
    ].join('\n') + '\n';
}

async function prepareReplay(caseFile) {
    const code = basename(dirname(fileURLToPath(caseFile)));
    const { values } = parseArgs({ options: {
        source: { type: 'string' }, out: { type: 'string' },
        rules: { type: 'string' }, help: { type: 'boolean' },
    } });
    if (values.help) {
        console.log(`node ${code}/main.mjs --source <研发平台本机Git仓库> --out <仓库外材料父目录> [--rules <本轮Review规则标识>]`);
        return;
    }
    const context = process.env.TIANTA_TEST_CONTEXT
        ? JSON.parse(await readFile(process.env.TIANTA_TEST_CONTEXT, 'utf8')) : null;
    const sourcePath = values.source ?? context?.workspaceDirectory;
    const out = values.out ?? context?.outputDirectory;
    if (!sourcePath || !out) throw new Error('请指定本机源码仓库 --source 和仓库外的材料父目录 --out。');
    const source = await realpath(sourcePath);
    const definition = await loadCase(caseFile, code);
    if (context && (context.caseCode !== code || context.caseRevisionId !== definition.caseRevisionId
        || context.purpose !== 'materials')) throw new Error('本机运行上下文与准确用例不符。');
    const samples = ['historical', 'control'].map(variant => ({
        sampleId: `sample-${randomUUID().slice(0, 12)}`,
        variant,
        material: prepareSample(source, definition, variant),
        definition,
    }));
    samples.sort((left, right) => left.sampleId.localeCompare(right.sampleId));

    const destination = resolve(out);
    await mkdir(destination, { recursive: true });
    const run = await mkdtemp(join(destination, 'review-replay-'));
    const moderator = join(run, 'moderator-only');
    await mkdir(moderator);
    const manifest = { createdAt: new Date().toISOString(), reviewRules: values.rules ?? null, samples: [] };
    for (const entry of samples) {
        const sha256 = await writeSample(run, entry);
        const { sampleId, definition, variant } = entry;
        manifest.samples.push({ sampleId, variant, caseCode: definition.code, caseRevisionId: definition.caseRevisionId,
            base: definition.base, ...definition.samples[variant], historicalReports: definition.rubric.historicalReports,
            taskId: definition.rubric.taskId, sha256 });
    }
    const guide = moderatorNotes(samples);
    const manifestText = JSON.stringify(manifest, null, 2) + '\n';
    await writeFile(join(moderator, 'result-guide.md'), guide, { flag: 'wx' });
    await writeFile(join(moderator, 'manifest.json'), manifestText, { flag: 'wx' });
    const files = manifest.samples.flatMap(sample => Object.entries(sample.sha256).map(([path, sha256]) => ({
        path: `reviewer-input/${sample.sampleId}/${path}`, sha256,
    })));
    files.push({ path: 'moderator-only/result-guide.md', sha256: digest(guide) },
        { path: 'moderator-only/manifest.json', sha256: digest(manifestText) });
    console.log(JSON.stringify({ status: 'materials-prepared', run,
        materialReceipt: { files, inputs: { baseCommit: definition.base,
            sourceCommits: Object.values(definition.samples).map(sample => sample.commit),
            rulesSha256: values.rules ? digest(values.rules) : null } },
        reviewerInputs: samples.map(({ sampleId }) => join(run, 'reviewer-input', sampleId)),
        moderatorGuide: join(moderator, 'result-guide.md') }, null, 2));
}

export async function runReviewReplay(caseFile) {
    try {
        await prepareReplay(caseFile);
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
