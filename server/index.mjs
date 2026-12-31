// 聊天缓存管理 - SillyTavern 服务端插件
// 不改写现有聊天。酒馆的备份只在用户确认后删除；
// 快被酒馆挤掉的旧备份会移到插件的 kept 文件夹，按“每个聊天留几份”保管。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { BACKUP_RE, DEFAULT_KEEP, buildImport, isGreeting, keepers, keysFor, parse, previewOf, stamp, summarize } from '../core.mjs';

export const info = {
    id: 'chat-cache-manager',
    name: '聊天缓存管理',
    description: '查看、锁定、导入 SillyTavern 自动备份的聊天',
};

const VERSION = '1.4.0';
// 只有解析规则变了、旧索引不能再用时才加 1，否则更新插件后会白白重读全部备份
const INDEX_VERSION = 2;
const PARALLEL = 3;
const MAX_KEEP = 50;
const CHECK_INTERVAL = 60 * 1000;

/** @type {Map<string, any>} 每个用户一份扫描状态 */
const states = new Map();

class UserError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

// ---------- 小工具 ----------

function readJson(file, fallback) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return fallback;
    }
}

// 先写临时文件再改名，避免中途断电留下半个文件
async function writeAtomic(file, data) {
    const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
        await fsp.writeFile(tmp, data, 'utf8');
        await fsp.rename(tmp, file);
    } catch (error) {
        await fsp.rm(tmp, { force: true });
        throw error;
    }
}

const sha1 = text => crypto.createHash('sha1').update(text).digest('hex');

// ---------- 用户目录 ----------

function getPaths(request) {
    const dirs = request.user?.directories;
    if (!dirs?.root || !dirs?.backups) throw new UserError('读取不到酒馆的用户目录', 500);
    const home = path.resolve(dirs.root, 'chat-cache-manager');
    return {
        handle: request.user.profile.handle,
        admin: !!request.user.profile.admin,
        dirs,
        home,
        locked: path.join(home, 'locked'),
        kept: path.join(home, 'kept'),
        index: path.join(home, 'index.json'),
        config: path.join(home, 'config.json'),
    };
}

function backupDir(paths) {
    const custom = readJson(paths.config, {}).backupDir;
    return typeof custom === 'string' && custom && paths.admin ? custom : path.resolve(paths.dirs.backups);
}

function keepCount(paths) {
    const value = Number(readJson(paths.config, {}).keep);
    return Number.isInteger(value) && value >= 1 && value <= MAX_KEEP ? value : DEFAULT_KEEP;
}

async function saveConfig(paths, changes) {
    await fsp.mkdir(paths.home, { recursive: true });
    await writeAtomic(paths.config, JSON.stringify({ ...readJson(paths.config, {}), ...changes }));
}

/** 只接受单纯的 .jsonl 文件名，杜绝路径穿越 */
function safeName(value) {
    const name = String(value ?? '');
    if (!name || name !== path.basename(name) || /[/\\\0:]/.test(name) || !name.toLowerCase().endsWith('.jsonl')) {
        throw new UserError('文件名不正确');
    }
    return name;
}

async function listDir(dir) {
    try {
        const entries = await fsp.readdir(dir, { withFileTypes: true });
        return entries.filter(e => e.isFile() && e.name.toLowerCase().endsWith('.jsonl')).map(e => e.name);
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

/** 依次找：锁定副本、酒馆备份、插件保管 */
async function findBackup(paths, value) {
    const name = safeName(value);
    for (const dir of [paths.locked, backupDir(paths), paths.kept]) {
        const file = path.join(dir, name);
        const stat = await fsp.lstat(file).catch(() => null);
        if (stat?.isFile()) return { name, file, stat };
    }
    throw new UserError('这份备份已经不在了，请刷新列表', 404);
}

// ---------- 扫描 ----------

async function scan(paths, state) {
    const dir = backupDir(paths);
    if (state.dir !== dir) {
        const saved = readJson(paths.index, {});
        state.cache = saved.version === INDEX_VERSION && saved.dir === dir ? (saved.files ?? {}) : {};
        state.dir = dir;
    }

    const [normal, locked, kept] = await Promise.all([listDir(dir), listDir(paths.locked), listDir(paths.kept)]);
    state.dirFound = normal !== null;
    const normalSet = new Set(normal ?? []);
    const lockedSet = new Set(locked ?? []);
    const keptSet = new Set(kept ?? []);
    const names = [...new Set([...normalSet, ...lockedSet, ...keptSet])];

    const next = {};
    const queue = [];
    for (const name of names) {
        const file = path.join(lockedSet.has(name) ? paths.locked : normalSet.has(name) ? dir : paths.kept, name);
        const stat = await fsp.stat(file).catch(() => null);
        if (!stat) continue;
        const flags = { locked: lockedSet.has(name), original: normalSet.has(name) || keptSet.has(name) };
        const mtime = Math.round(stat.mtimeMs / 1000);
        const old = state.cache[name];
        if (old && old.size === stat.size && old.mtime === mtime) {
            next[name] = { ...old, ...flags };
        } else {
            queue.push({ name, file, size: stat.size, mtime, flags });
        }
    }

    state.total = queue.length;
    state.done = 0;
    const changed = queue.length > 0 || Object.keys(next).length !== Object.keys(state.cache).length;

    const worker = async () => {
        for (let job = queue.shift(); job; job = queue.shift()) {
            let summary;
            try {
                summary = summarize(await fsp.readFile(job.file, 'utf8'), sha1);
            } catch (error) {
                if (error.code === 'ENOENT') { state.done++; continue; }
                summary = { broken: true };
            }
            const match = job.name.match(BACKUP_RE);
            next[job.name] = {
                size: job.size, mtime: job.mtime, key: match?.[1] ?? '', time: match?.[2] ?? '', ...summary, ...job.flags,
            };
            state.done++;
            // 让出事件循环，扫描时酒馆照样能聊天
            await new Promise(resolve => setImmediate(resolve));
        }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));

    state.cache = next;
    if (changed) {
        await fsp.mkdir(paths.home, { recursive: true });
        await writeAtomic(paths.index, JSON.stringify({ version: INDEX_VERSION, dir, files: next }));
    }
}

function getState(paths) {
    let state = states.get(paths.handle);
    if (!state) {
        state = {
            cache: {}, dir: null, running: null, total: 0, done: 0, error: '', dirFound: true,
            tail: Promise.resolve(), ids: new Map(), checked: 0, paths,
        };
        states.set(paths.handle, state);
    }
    state.paths = paths;
    return state;
}

/** 扫描、移动、删除排队进行，避免互相看到一半的结果 */
function exclusive(state, task) {
    const run = state.tail.then(task);
    state.tail = run.catch(() => { });
    return run;
}

function startScan(paths) {
    const state = getState(paths);
    if (!state.running) {
        state.error = '';
        state.total = 0;
        state.done = 0;
        state.running = exclusive(state, () => scan(paths, state))
            .catch(error => {
                console.error('[聊天缓存管理] 扫描失败', error);
                state.error = error.message;
            })
            .finally(() => { state.running = null; });
    }
    return state;
}

// ---------- 每个聊天保留几份 ----------

/** 酒馆自己的保留上限；读不到就用它的默认值 */
let limits;
async function getLimits() {
    if (limits) return limits;
    try {
        const { getConfigValue } = await import(pathToFileURL(path.join(process.cwd(), 'src', 'util.js')));
        limits = {
            each: Number(getConfigValue('backups.common.numberOfBackups', 50, 'number')),
            total: Number(getConfigValue('backups.chat.maxTotalBackups', -1, 'number')),
        };
    } catch {
        limits = { each: 50, total: -1 };
    }
    return limits;
}

/** 酒馆按修改时间删最旧的。提前找出快轮到被删的那些 */
export function endangered(files, { each, total }) {
    const result = new Set();
    const check = (list, limit) => {
        if (!Number.isFinite(limit) || limit < 0) return;
        const safe = limit - Math.min(15, Math.ceil(limit / 3));
        for (const file of list.slice(0, Math.max(0, list.length - safe))) result.add(file.name);
    };
    const sorted = [...files].sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const key of new Set(sorted.map(file => file.key))) {
        // 和酒馆一样按文件名开头匹配：旧版中文名会互相算在一起
        check(sorted.filter(file => file.name.startsWith(`chat_${key}_`)), each);
    }
    check(sorted, total);
    return result;
}

async function firstLine(file) {
    const stream = fs.createReadStream(file, { encoding: 'utf8' });
    const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
        for await (const line of reader) return line;
        return '';
    } finally {
        reader.close();
        stream.destroy();
    }
}

/** 只读第一行就能知道是哪个聊天，不必读完几十 MB */
async function chatIdOf(state, file) {
    const tag = `${file.name}|${file.size}`;
    if (state.ids.has(tag)) return state.ids.get(tag);
    const known = state.cache[file.name];
    let id = known?.size === file.size ? known.chatId : undefined;
    if (!id) id = parse(await firstLine(file.path))?.chat_metadata?.integrity;
    if (!id) id = summarize(await fsp.readFile(file.path, 'utf8'), sha1).chatId;
    state.ids.set(tag, id ?? null);
    return id ?? null;
}

async function statAll(dir) {
    const files = [];
    for (const name of await listDir(dir) ?? []) {
        const key = name.match(/^chat_(.*)_\d{8}-\d{6}\.jsonl$/)?.[1];
        if (key === undefined) continue;
        const full = path.join(dir, name);
        const stat = await fsp.stat(full).catch(() => null);
        if (stat) files.push({ name, key, path: full, size: stat.size, mtimeMs: stat.mtimeMs });
    }
    return files;
}

/** 每个聊天最新的 count 份，加上最大的一份（通常也是最长的） */
async function worthKeeping(state, files, count) {
    const chats = new Map();
    for (const file of files) {
        const id = await chatIdOf(state, file);
        if (!id) continue;
        if (!chats.has(id)) chats.set(id, []);
        chats.get(id).push(file);
    }
    const worth = new Set();
    for (const list of chats.values()) {
        list.sort((a, b) => b.mtimeMs - a.mtimeMs);
        list.slice(0, count).forEach(file => worth.add(file.name));
        worth.add(list.reduce((a, b) => (b.size > a.size ? b : a)).name);
    }
    return worth;
}

async function protect(paths, state) {
    // 用户改看别的文件夹时，仍然只保管酒馆真正在用的备份
    const source = path.resolve(paths.dirs.backups);
    const normal = await statAll(source);
    const danger = endangered(normal, await getLimits());
    const kept = await statAll(paths.kept);
    if (!danger.size && !kept.length) return;

    const names = new Set(normal.map(file => file.name));
    const all = [...normal, ...kept.filter(file => !names.has(file.name))];
    // 只看相关角色，其它角色的备份不用读
    const keys = new Set([...normal.filter(file => danger.has(file.name)), ...kept].map(file => file.key));
    const worth = await worthKeeping(state, all.filter(file => keys.has(file.key)), keepCount(paths));

    for (const file of normal) {
        if (!danger.has(file.name) || !worth.has(file.name)) continue;
        const summary = summarize(await fsp.readFile(file.path, 'utf8').catch(() => ''), sha1);
        if (summary.broken || isGreeting(summary)) continue;
        const target = path.join(paths.kept, file.name);
        if (fs.existsSync(target)) continue;
        await fsp.mkdir(paths.kept, { recursive: true });
        // 移动而不是复制，不多占空间；酒馆刚好先删掉就算了
        await fsp.rename(file.path, target).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    // 这些本来早该被酒馆删掉，超出份数就不再保管
    for (const file of kept) {
        if (!worth.has(file.name)) await fsp.rm(file.path, { force: true });
    }
    const alive = new Set(all.map(file => `${file.name}|${file.size}`));
    for (const tag of state.ids.keys()) if (!alive.has(tag)) state.ids.delete(tag);
}

function runProtect(paths) {
    const state = getState(paths);
    state.checked = Date.now();
    return exclusive(state, () => protect(paths, state))
        .catch(error => console.error('[聊天缓存管理] 保管旧备份失败', error));
}

/** 文件名标识 -> 可能的角色卡 / 群聊 */
async function ownerMap(paths) {
    const map = {};
    const add = (name, value) => {
        for (const { key, exact } of keysFor(name)) (map[key] ??= []).push({ ...value, exact });
    };
    const cards = await fsp.readdir(paths.dirs.characters).catch(() => []);
    for (const file of cards) {
        if (file.toLowerCase().endsWith('.png')) add(file.replace('.png', ''), { avatar: file });
    }
    const groups = await fsp.readdir(paths.dirs.groups).catch(() => []);
    for (const file of groups) {
        if (!file.endsWith('.json')) continue;
        const group = readJson(path.join(paths.dirs.groups, file), null);
        if (!group) continue;
        // 群聊备份按聊天 ID 命名，不是按群 ID
        for (const id of new Set([group.id, ...(group.chats ?? [])])) {
            if (id) add(String(id), { groupId: String(group.id), group: String(group.name ?? '群聊') });
        }
    }
    return map;
}

// ---------- 接口 ----------

function route(handler) {
    return async (request, response) => {
        try {
            response.json(await handler(getPaths(request), request.body ?? {}));
        } catch (error) {
            if (!(error instanceof UserError)) console.error('[聊天缓存管理]', error);
            response.status(error.status ?? 500).json({ error: error.message || '未知错误' });
        }
    };
}

async function remove(paths, body) {
    if (!Array.isArray(body.files) || !body.files.length) throw new UserError('没有选中备份');
    const names = [...new Set(body.files.map(safeName))];
    // 先重新核对文件夹，保护规则按最新情况算，不相信页面传来的状态
    await states.get(paths.handle)?.running;
    const state = startScan(paths);
    await state.running;
    if (state.error) throw new UserError(`扫描失败，没有删除：${state.error}`, 500);

    const keep = keepers(state.cache);
    const dir = state.dir;
    const result = { deleted: 0, bytes: 0, skipped: 0 };
    await exclusive(state, async () => { for (const name of names) {
        const item = state.cache[name];
        if (!item || item.locked || !item.original || keep.has(name)) {
            result.skipped++;
            continue;
        }
        try {
            // 可能在酒馆备份里，也可能在插件保管处
            const file = path.join(dir, name);
            await fsp.unlink(fs.existsSync(file) ? file : path.join(paths.kept, name));
            result.deleted++;
            result.bytes += item.size;
        } catch (error) {
            console.error('[聊天缓存管理] 删除失败', name, error);
            result.skipped++;
        }
    } });
    return result;
}

/** 某个角色或群聊现有的聊天名，用来排序号 */
async function chatNames(paths, body) {
    if (body.groupId !== undefined) {
        const id = String(body.groupId);
        if (!id || id !== path.basename(id) || /[/\\\0:]/.test(id)) throw new UserError('群聊不正确');
        const chats = readJson(path.join(paths.dirs.groups, `${id}.json`), {}).chats ?? [];
        const files = new Set(await listDir(paths.dirs.groupChats));
        return { names: chats.map(String).filter(name => files.has(`${name}.jsonl`)) };
    }
    const avatar = String(body.avatar ?? '');
    if (!avatar.toLowerCase().endsWith('.png') || avatar !== path.basename(avatar) || /[/\\\0:]/.test(avatar)) {
        throw new UserError('角色卡不正确');
    }
    const files = await listDir(path.join(paths.dirs.chats, avatar.replace('.png', '')));
    return { names: (files ?? []).map(name => name.slice(0, -'.jsonl'.length)) };
}

async function list(paths, body) {
    // poll 只查询进度，不重新开始扫描
    if (!body.poll) runProtect(paths);
    const state = body.poll && states.has(paths.handle) ? states.get(paths.handle) : startScan(paths);
    // 没有新文件时通常瞬间完成，不必让页面再问一次
    if (state.running) await Promise.race([state.running, new Promise(r => setTimeout(r, 700))]);
    if (state.running) return { scanning: true, done: state.done, total: state.total };
    if (state.error) throw new UserError(`扫描失败：${state.error}`, 500);
    const keep = keepers(state.cache);
    const count = keepCount(paths);
    const recent = keepers(state.cache, count);
    return {
        scanning: false,
        keepCount: count,
        dir: state.dir,
        dirFound: state.dirFound,
        items: Object.entries(state.cache).map(([file, item]) => ({ file, ...item, keep: keep.has(file), recent: recent.has(file), greeting: isGreeting(item) })),
        owners: await ownerMap(paths),
    };
}

async function preview(paths, body) {
    const { file } = await findBackup(paths, body.file);
    return previewOf(await fsp.readFile(file, 'utf8'), body.before, body.count);
}
async function lock(paths, body) {
    const { name, file, stat } = await findBackup(paths, body.file);
    const target = path.join(paths.locked, name);
    if (file === target) return { ok: true };
    await fsp.mkdir(paths.locked, { recursive: true });
    const tmp = `${target}.tmp`;
    await fsp.copyFile(file, tmp);
    if ((await fsp.stat(tmp)).size !== stat.size) {
        await fsp.rm(tmp, { force: true });
        throw new UserError('复制不完整，没有锁定，请检查剩余空间', 500);
    }
    await fsp.utimes(tmp, stat.atime, stat.mtime);
    await fsp.rename(tmp, target);
    return { ok: true };
}

async function unlock(paths, body) {
    const name = safeName(body.file);
    const source = path.join(paths.locked, name);
    const sourceStat = await fsp.stat(source).catch(() => null);
    if (!sourceStat) return { ok: true };
    const original = path.join(backupDir(paths), name);
    const originalStat = await fsp.stat(original).catch(() => fsp.stat(path.join(paths.kept, name)).catch(() => null));
    if (originalStat && originalStat.size === sourceStat.size) {
        // 原备份还在，去掉副本即可
        await fsp.rm(source);
    } else if (originalStat) {
        throw new UserError('原备份和锁定副本不一样，为免丢失没有解锁');
    } else {
        // 原备份已被酒馆清掉：把唯一的一份放回去，不删除
        await fsp.copyFile(source, original, fs.constants.COPYFILE_EXCL);
        await fsp.utimes(original, sourceStat.atime, sourceStat.mtime);
        await fsp.rm(source);
    }
    return { ok: true };
}

/** 用不重复的文件名写入，绝不覆盖现有聊天；返回聊天名 */
async function writeNewChat(folder, base, data) {
    await fsp.mkdir(folder, { recursive: true });
    for (let i = 1; i < 100; i++) {
        const chat = i === 1 ? base : `${base} (${i})`;
        try {
            await fsp.writeFile(path.join(folder, `${chat}.jsonl`), data, { encoding: 'utf8', flag: 'wx' });
            return chat;
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
        }
    }
    throw new UserError('同名聊天太多，没有导入', 500);
}

async function importChat(paths, body) {
    const { file } = await findBackup(paths, body.file);
    const toGroup = body.groupId !== undefined;
    const groupId = String(body.groupId ?? '');
    const groupFile = path.join(paths.dirs.groups, `${groupId}.json`);
    const avatar = String(body.avatar ?? '');
    if (toGroup) {
        if (!groupId || groupId !== path.basename(groupId) || /[/\\\0:]/.test(groupId) || !fs.existsSync(groupFile)) {
            throw new UserError('找不到要导入的群聊');
        }
    } else if (!avatar.toLowerCase().endsWith('.png') || avatar !== path.basename(avatar) || /[/\\\0:]/.test(avatar)
        || !fs.existsSync(path.join(paths.dirs.characters, avatar))) {
        throw new UserError('找不到要导入的角色卡');
    }

    const { data, title } = buildImport(await fsp.readFile(file, 'utf8'), { toGroup, name: body.name, integrity: crypto.randomUUID() });
    const base = `${title} ${stamp()}`;

    if (toGroup) {
        const group = readJson(groupFile, null);
        if (!group) throw new UserError('群聊文件读取失败，没有导入', 500);
        const chat = await writeNewChat(paths.dirs.groupChats, base, data);
        try {
            group.chats = [...(Array.isArray(group.chats) ? group.chats : []), chat];
            await writeAtomic(groupFile, JSON.stringify(group, null, 4));
        } catch (error) {
            await fsp.rm(path.join(paths.dirs.groupChats, `${chat}.jsonl`), { force: true });
            throw error;
        }
        return { ok: true, chat };
    }

    const folder = path.join(paths.dirs.chats, avatar.replace('.png', ''));
    return { ok: true, chat: await writeNewChat(folder, base, data) };
}

async function setDir(paths, body) {
    if (!paths.admin) throw new UserError('只有管理员可以改备份路径', 403);
    const value = String(body.dir ?? '').trim();
    if (states.get(paths.handle)?.running) throw new UserError('正在扫描，请等它完成再改路径');
    if (value) {
        const stat = path.isAbsolute(value) ? await fsp.stat(value).catch(() => null) : null;
        if (!stat?.isDirectory()) throw new UserError('找不到这个文件夹，请填写完整路径');
    }
    await saveConfig(paths, { backupDir: value ? path.resolve(value) : '' });
    return { ok: true, dir: backupDir(paths) };
}

async function setKeep(paths, body) {
    const keep = Number(body.keep);
    if (!Number.isInteger(keep) || keep < 1 || keep > MAX_KEEP) throw new UserError(`请填 1 到 ${MAX_KEEP} 的整数`);
    await saveConfig(paths, { keep });
    return { ok: true, keep };
}

/** 页面一打开就会调用，服务端由此知道要照看哪个用户 */
async function ping(paths) {
    if (Date.now() - getState(paths).checked > CHECK_INTERVAL / 2) runProtect(paths);
    return { ok: true, version: VERSION };
}

let timer;

export async function init(router) {
    timer = setInterval(() => { for (const state of states.values()) runProtect(state.paths); }, CHECK_INTERVAL);
    timer.unref();
    router.post('/ping', route(ping));
    router.post('/set-keep', route(setKeep));
    router.post('/list', route(list));
    router.post('/preview', route(preview));
    router.post('/lock', route(lock));
    router.post('/unlock', route(unlock));
    router.post('/import', route(importChat));
    router.post('/delete', route(remove));
    router.post('/chat-names', route(chatNames));
    router.post('/set-dir', route(setDir));
    console.log(`[聊天缓存管理] 服务端插件 ${VERSION} 已加载`);
}

export async function exit() {
    clearInterval(timer);
}

export default { info, init, exit };
