// 基本模式：没装服务端插件时，用酒馆自带的备份接口查看、预览、导入、删除
import { uuidv4 } from '/scripts/utils.js';
import { editGroup } from '/scripts/group-chats.js';
import { localforage } from '/lib.js';
import { BACKUP_RE, DEFAULT_KEEP, buildImport, isGreeting, keepers, keysFor, previewOf, sha256, summarize } from './core.mjs';

const CACHE_VERSION = 1;
const PARALLEL = 2;
const ctx = () => SillyTavern.getContext();
const store = localforage.createInstance({ name: 'ChatCacheManager' });

let entries = null;
let index = null;
let opened = { file: '', text: '' };

async function post(url, body, form = false) {
    const headers = { ...ctx().getRequestHeaders() };
    // 上传文件时要让浏览器自己填类型
    if (form) delete headers['Content-Type'];
    const response = await fetch(url, { method: 'POST', headers, body: form ? body : JSON.stringify(body), cache: 'no-cache' });
    if (!response.ok) throw Object.assign(new Error(`酒馆没有正常响应（${response.status}）`), { status: response.status });
    return response;
}

function toBytes(label) {
    const m = String(label ?? '').match(/^([\d.]+)\s*([KMG]?)B$/i);
    return m ? Math.round(m[1] * 1024 ** ['', 'K', 'M', 'G'].indexOf(m[2].toUpperCase())) : 0;
}

async function fetchEntries() {
    const response = await post('/api/backups/chat/get', {}).catch(error => {
        throw error.status === 404 ? new Error('OLD_TAVERN') : error;
    });
    entries = (await response.json()).map(info => {
        const [, key = '', time = ''] = info.file_name.match(BACKUP_RE) ?? [];
        return { file: info.file_name, label: info.file_size, key, time };
    });
}

function ownerMap() {
    const map = {};
    const add = (name, value) => {
        for (const { key, exact } of keysFor(name)) (map[key] ??= []).push({ ...value, exact });
    };
    for (const { avatar } of ctx().characters) if (avatar) add(avatar.replace('.png', ''), { avatar });
    for (const group of ctx().groups) {
        for (const id of new Set([group.id, ...(group.chats ?? [])])) {
            if (id) add(String(id), { groupId: String(group.id), group: String(group.name ?? '群聊') });
        }
    }
    return map;
}

async function readText(file) {
    if (opened.file === file) return opened.text;
    const response = await post('/api/backups/chat/download', { name: file }).catch(error => {
        throw error.status === 404 ? new Error('这份备份已经不在了，请刷新列表') : error;
    });
    const text = await response.text();
    opened = { file, text };
    return text;
}

function toItem(entry) {
    const m = entry.time.match(/^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)$/);
    const mtime = m ? Math.round(new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() / 1000) : 0;
    return { ...index[entry.file], key: entry.key, time: entry.time, mtime, locked: false, original: true };
}

const known = entry => index[entry.file]?.label === entry.label;

/** 只有这个角色标识的备份全部读过，才能判断哪份最新、哪份最长 */
function readyFiles() {
    const missing = new Set(entries.filter(entry => !known(entry)).map(entry => entry.key));
    return Object.fromEntries(entries.filter(entry => !missing.has(entry.key)).map(entry => [entry.file, toItem(entry)]));
}

/**
 * 读取备份。target 不为空时只读可能属于它的，省流量也快得多。
 * 返回 null 表示中途被取消。
 */
export async function list({ target, fresh, onProgress, cancelled }) {
    if (!index) {
        const saved = await store.getItem('index').catch(() => null);
        index = saved?.version === CACHE_VERSION ? saved.files : {};
    }
    if (fresh || !entries) await fetchEntries();
    if (cancelled()) return null;

    const owners = ownerMap();
    const wanted = entry => {
        if (!target) return true;
        const found = owners[entry.key];
        // 群聊里还要列出“原聊天已不在”的备份，它们的标识是日期
        if (!found) return !!target.groupId && /^(branch__\d+___)?\d{4}_\d{1,2}_\d{1,2}_/.test(entry.key);
        return found.some(owner => (target.groupId ? owner.groupId === target.groupId : owner.avatar === target.avatar));
    };
    const queue = entries.filter(entry => wanted(entry) && !known(entry));
    const total = queue.length;
    let done = 0;
    const save = () => {
        const alive = new Set(entries.map(entry => entry.file));
        for (const file of Object.keys(index)) if (!alive.has(file)) delete index[file];
        // 存不下也不影响使用，只是下次要重新读
        return store.setItem('index', { version: CACHE_VERSION, files: index }).catch(() => { });
    };
    const gone = new Set();
    const worker = async () => {
        while (queue.length && !cancelled()) {
            onProgress(done, total);
            const entry = queue.shift();
            const response = await post('/api/backups/chat/download', { name: entry.file }).catch(error => {
                if (error.status === 404) return null;
                throw error;
            });
            if (response) {
                const blob = await response.blob();
                index[entry.file] = { label: entry.label, size: blob.size, ...summarize(await blob.text(), sha256) };
            } else {
                gone.add(entry.file);
            }
            done++;
            if (done % 25 === 0) await save();
        }
    };
    try {
        await Promise.all(Array.from({ length: PARALLEL }, worker));
    } finally {
        // 中途取消或出错时，读过的也留着
        entries = entries.filter(entry => !gone.has(entry.file));
        if (total) await save();
    }
    if (cancelled()) return null;

    const files = readyFiles();
    const keep = keepers(files);
    const recent = keepers(files, DEFAULT_KEEP);
    return {
        keepCount: DEFAULT_KEEP, dir: '', dirFound: true, owners,
        items: Object.entries(files).map(([file, item]) => ({ file, ...item, keep: keep.has(file), recent: recent.has(file), greeting: isGreeting(item) })),
    };
}

async function remove({ files }) {
    const ready = readyFiles();
    const keep = keepers(ready);
    const result = { deleted: 0, bytes: 0, skipped: 0 };
    for (const file of new Set(files)) {
        if (!ready[file] || keep.has(file)) {
            result.skipped++;
            continue;
        }
        try {
            await post('/api/backups/chat/delete', { name: file });
            entries = entries.filter(entry => entry.file !== file);
            result.deleted++;
            result.bytes += ready[file].size || toBytes(ready[file].label);
        } catch (error) {
            console.error('[聊天缓存管理] 删除失败', file, error);
            result.skipped++;
        }
    }
    return result;
}

async function importChat({ file, avatar, groupId, name }) {
    const { data, title } = buildImport(await readText(file), { toGroup: !!groupId, name, integrity: uuidv4() });
    const form = new FormData();
    form.append('avatar', new File([data], 'chat.jsonl', { type: 'application/json-lines' }));
    if (groupId) {
        const group = ctx().groups.find(g => String(g.id) === groupId);
        if (!group) throw new Error('找不到要导入的群聊');
        const result = await (await post('/api/chats/group/import', form, true)).json();
        if (!result.res) throw new Error('酒馆没有接受这份聊天，没有导入');
        group.chats.push(result.res);
        await editGroup(group.id, true, false);
        return { chat: result.res };
    }
    form.append('file_type', 'jsonl');
    form.append('avatar_url', avatar);
    form.append('character_name', title);
    form.append('user_name', ctx().name1);
    const result = await (await post('/api/chats/import', form, true)).json();
    const chat = result.fileNames?.[0];
    if (!result.res || !chat) throw new Error('酒馆没有接受这份聊天，没有导入');
    return { chat: chat.replace(/\.jsonl$/, '') };
}

async function chatNames({ avatar, groupId }) {
    if (groupId) return { names: (ctx().groups.find(g => String(g.id) === groupId)?.chats ?? []).map(String) };
    const files = await (await post('/api/characters/chats', { avatar_url: avatar, simple: true })).json();
    return { names: (Array.isArray(files) ? files : Object.values(files)).filter(x => x?.file_name).map(x => x.file_name.replace(/\.jsonl$/, '')) };
}

export const actions = {
    'delete': remove,
    'import': importChat,
    'chat-names': chatNames,
    'preview': async ({ file, before, count }) => previewOf(await readText(file), before, count),
};
