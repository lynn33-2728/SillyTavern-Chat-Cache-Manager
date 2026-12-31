// 聊天缓存管理 - SillyTavern 前端扩展
import { displayPastChats, isChatSaving, is_send_press, renameGroupOrCharacterChat } from '/script.js';
import { is_group_generating } from '/scripts/group-chats.js';
import { timestampToMoment } from '/scripts/utils.js';

const API = '/api/plugins/chat-cache-manager';
const VERSION = '1.3.1';
const PAGE = 60;
const ctx = () => SillyTavern.getContext();

const state = {
    items: [], owners: {}, dir: '', dirFound: true,
    scope: 'current', hideShort: true, search: '', limit: PAGE,
    selected: new Set(), expanded: new Set(), loading: 0, open: false,
};
let root;

// ---------- 小工具 ----------

function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
        if (key === 'class') node.className = value;
        else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
        else if (key in node) node[key] = value;
        else node.setAttribute(key, value);
    }
    // 一律按纯文本插入，聊天里的 HTML 和脚本不会执行
    node.append(...children.filter(child => child !== null && child !== undefined && child !== false));
    return node;
}

function iconButton(icon, title, onclick) {
    return el('button', { type: 'button', class: `ccm-icon fa-solid ${icon}`, title, 'aria-label': title, onclick });
}

async function api(action, body = {}) {
    const response = await fetch(`${API}/${action}`, {
        method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => null);
    if (data?.error) throw new Error(data.error);
    if (response.status === 404) throw new Error('NO_PLUGIN');
    if (!response.ok || !data) throw new Error(`酒馆没有正常响应（${response.status}）`);
    return data;
}

function fail(error) {
    console.error('[聊天缓存管理]', error);
    toastr.error(error.message === 'NO_PLUGIN' ? '服务端还是旧版或没有运行，请更新服务端并重启酒馆' : error.message, '聊天缓存管理');
}

function formatSize(bytes) {
    return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatTime(item) {
    const m = item.time?.match(/^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)$/);
    return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}` : new Date(item.mtime * 1000).toLocaleString();
}

/** 弹出选择框，返回按钮对应的值；取消返回 null */
async function choose(lines, buttons) {
    const { callGenericPopup, POPUP_TYPE } = ctx();
    const content = el('div', { class: 'ccm-dialog' }, ...lines.map(line => el('p', {}, line)));
    const [first, ...rest] = buttons;
    const result = await callGenericPopup(content, POPUP_TYPE.CONFIRM, '', {
        okButton: first.label,
        cancelButton: '取消',
        customButtons: rest.map((button, i) => ({ text: button.label, result: 100 + i })),
    });
    if (result === 1 || result === true) return first.value;
    return rest[Number(result) - 100]?.value ?? null;
}

// ---------- 归属判断 ----------

function currentTarget() {
    const context = ctx();
    if (context.groupId) {
        const group = context.groups.find(g => String(g.id) === String(context.groupId));
        return { groupId: String(context.groupId), name: group?.name ?? '群聊' };
    }
    const character = context.characters[context.characterId];
    return character ? { avatar: character.avatar, name: character.name } : null;
}

/** 群聊备份用日期作标识；对不上任何角色卡时，按群聊处理 */
function looksLikeGroup(item) {
    return item.groupChat || (!state.owners[item.key]?.length && /^(branch__\d+___)?\d{4}_\d{1,2}_\d{1,2}_/.test(item.key));
}

/** 找出备份属于哪张角色卡；同名卡片可能不止一张 */
function resolveOwner(item) {
    const characters = ctx().characters;
    const candidates = state.owners[item.key] ?? [];
    const groups = candidates.filter(c => c.group);
    if (groups.length) return { avatars: [], groupId: groups[0].groupId, label: `群聊：${groups[0].group}` };

    const cards = candidates.map(c => ({ ...c, card: characters.find(x => x.avatar === c.avatar) })).filter(c => c.card);
    // 旧版中文名全变下划线，必须再核对聊天里的角色名
    let found = cards.filter(c => c.card.name === item.name).map(c => c.card);
    if (!found.length) found = cards.filter(c => c.exact).map(c => c.card);
    if (!found.length && item.name) found = characters.filter(c => c.name === item.name);
    return {
        avatars: found.map(c => c.avatar),
        groupId: null,
        label: `${found[0]?.name || item.name || '认不出角色'}${item.groupChat ? '（群聊，原聊天已不在）' : ''}`,
    };
}

/** 聊天已从群聊里丢失的备份，只能按群成员推测，所以只用于显示 */
function mayBelongToCurrent(item, target) {
    if (belongsToCurrent(item, target)) return true;
    if (!target || item.owner.groupId || !item.groupChat) return false;
    if (target.avatar) return item.owner.avatars.includes(target.avatar);
    const { characters, groups } = ctx();
    const members = groups.find(g => String(g.id) === target.groupId)?.members ?? [];
    return characters.some(c => c.name === item.name && members.includes(c.avatar));
}

function belongsToCurrent(item, target) {
    if (!target) return false;
    return target.groupId ? item.owner.groupId === target.groupId : !item.groupChat && item.owner.avatars.includes(target.avatar);
}

// ---------- 读取 ----------

/** 标题旁显示版本；前端和服务端要分别更新，不一致时说清楚是哪边旧 */
async function showVersion() {
    const label = root.querySelector('.ccm-version');
    const notice = root.querySelector('.ccm-notice');
    const keep = root.querySelector('.ccm-keep input');
    label.textContent = `v${VERSION}`;
    let server;
    try {
        server = (await api('ping')).version;
    } catch {
        // 没装或连不上时，列表区域会显示具体原因
        notice.hidden = true;
        keep.disabled = true;
        return;
    }
    const same = server === VERSION;
    const serverOld = server.localeCompare(VERSION, undefined, { numeric: true }) < 0;
    keep.disabled = serverOld;
    notice.hidden = same;
    if (!same) {
        label.textContent = `前端 v${VERSION} · 服务端 v${server}`;
        notice.textContent = serverOld
            ? `服务端还是旧版 v${server}，部分功能用不了。请在 Termux 或命令行更新服务端，再重启酒馆。`
            : `前端还是旧版 v${VERSION}。请在【管理扩展】里更新，再刷新网页。`;
    }
}

async function load() {
    const ticket = ++state.loading;
    const stale = () => ticket !== state.loading || !state.open;
    const list = root.querySelector('.ccm-list');
    try {
        let data = await api('list');
        while (data.scanning) {
            if (stale()) return;
            list.replaceChildren(el('div', { class: 'ccm-empty' },
                `正在读取备份 ${data.done} / ${data.total}`, el('br'), '第一次会慢一些，以后只读新增的'));
            await new Promise(resolve => setTimeout(resolve, 600));
            data = await api('list', { poll: true });
        }
        if (stale()) return;
        state.owners = data.owners;
        state.dir = data.dir;
        root.querySelector('.ccm-keep input').value = data.keepCount ?? 10;
        state.dirFound = data.dirFound;
        state.items = data.items
            .map(item => ({ ...item, groupChat: looksLikeGroup(item) }))
            .map(item => ({ ...item, owner: resolveOwner(item) }))
            .sort((a, b) => b.mtime - a.mtime || b.file.localeCompare(a.file));
        const files = new Set(state.items.map(item => item.file));
        for (const file of state.selected) if (!files.has(file)) state.selected.delete(file);
        render();
    } catch (error) {
        if (stale()) return;
        list.replaceChildren(error.message === 'NO_PLUGIN' ? noPluginHelp() : el('div', { class: 'ccm-empty' }, error.message));
    }
}

function noPluginHelp() {
    return el('div', { class: 'ccm-empty' },
        el('b', {}, '服务端插件没有运行'),
        el('p', {}, '1. 按 README 的“第二步”把插件也装进酒馆的 plugins 文件夹'),
        el('p', {}, '2. 在 config.yaml 里设置 enableServerPlugins: true'),
        el('p', {}, '3. 重启酒馆，再刷新页面'));
}

// ---------- 列表 ----------

function visibleItems() {
    const target = currentTarget();
    const words = state.search.toLowerCase().split(/\s+/).filter(Boolean);
    let hidden = 0;
    const items = state.items.filter(item => {
        if (state.scope === 'current' && !mayBelongToCurrent(item, target)) return false;
        const text = `${item.owner.label} ${item.name} ${item.lastText} ${item.chatName ?? ''} ${item.file} ${formatTime(item)}`.toLowerCase();
        if (!words.every(word => text.includes(word))) return false;
        if (state.hideShort && item.greeting && !item.locked) {
            hidden++;
            return false;
        }
        return true;
    });
    return { items, hidden };
}

function row(item, extra = {}) {
    const avatar = item.owner.avatars[0];
    const checkbox = el('input', {
        type: 'checkbox', checked: state.selected.has(item.file), 'aria-label': '选中这份备份',
        onchange: event => {
            event.target.checked ? state.selected.add(item.file) : state.selected.delete(item.file);
            renderFooter();
        },
    });
    return el('div', { class: `ccm-row${extra.child ? ' ccm-child' : ''}`, 'data-file': item.file },
        checkbox,
        !extra.child && (avatar
            ? el('img', { class: 'ccm-avatar', loading: 'lazy', alt: '', src: `/thumbnail?type=avatar&file=${encodeURIComponent(avatar)}` })
            : el('div', { class: `ccm-avatar fa-solid ${item.owner.groupId || item.groupChat ? 'fa-users' : 'fa-question'}` })),
        el('div', { class: 'ccm-main', onclick: () => showPreview(item) },
            el('div', { class: 'ccm-title' },
                !extra.child && el('b', {}, item.owner.label),
                el('span', { class: 'ccm-count' }, `${item.rounds ?? 0} 回合 · ${item.messages ?? 0} 条`),
                item.locked && el('span', { class: 'ccm-tag' }, '已锁定'),
                extra.longest && el('span', { class: 'ccm-tag' }, '消息最多'),
                item.broken && el('span', { class: 'ccm-tag ccm-bad' }, item.size ? '文件损坏' : '空文件')),
            item.chatName && el('div', { class: 'ccm-meta' }, `聊天：${item.chatName}`),
            el('div', { class: 'ccm-meta' }, `${formatTime(item)} · ${formatSize(item.size)}`),
            el('div', { class: 'ccm-last' }, item.lastText ? `${item.lastName}：${item.lastText}` : '没有可显示的消息')),
        el('div', { class: 'ccm-actions' },
            iconButton(item.locked ? 'fa-lock' : 'fa-lock-open', item.locked ? '解除锁定' : '锁定：另存一份，酒馆清理旧备份时不会删掉', () => toggleLock([item], !item.locked)),
            iconButton('fa-file-import', '导入，恢复成一份新聊天', () => importItems([item]))));
}

/** 锁定的、每个聊天最新的和最长的都不能删；只有开场白的可以删。服务端还会再核对一遍 */
function canDelete(item) {
    return !item.locked && item.original && !item.keep;
}

function selectOld() {
    const old = visibleItems().items.filter(item => canDelete(item) && !item.recent);
    if (!old.length) {
        toastr.info(`这里没有超出保留份数的旧备份${state.hideShort ? '。想清理只有开场白的，先取消“隐藏”' : ''}`);
        return;
    }
    state.selected = new Set(old.map(item => item.file));
    render();
}

function render() {
    if (!root) return;
    const target = currentTarget();
    root.querySelector('[data-scope="current"]').textContent = target ? `当前：${target.name}` : '当前角色';
    for (const button of root.querySelectorAll('[data-scope]')) {
        button.classList.toggle('ccm-on', button.dataset.scope === state.scope);
        button.setAttribute('aria-pressed', String(button.dataset.scope === state.scope));
    }

    const { items, hidden } = visibleItems();
    root.querySelector('.ccm-short span').textContent = `隐藏只有开场白的${hidden ? `（${hidden}）` : ''}`;

    // 同一个聊天的多份备份收在一起
    const chats = new Map();
    for (const item of items) {
        const id = `${item.owner.avatars[0] ?? item.owner.label}|${item.chatId ?? item.file}`;
        if (!chats.has(id)) chats.set(id, []);
        chats.get(id).push(item);
    }

    const nodes = [];
    if (!state.dirFound) {
        nodes.push(el('div', { class: 'ccm-empty' }, `找不到备份文件夹：${state.dir}`, el('br'), '点右上角的文件夹按钮重新填写'));
    }
    for (const [id, group] of [...chats].slice(0, state.limit)) {
        const most = Math.max(...group.map(item => item.messages ?? 0));
        const [latest, ...older] = group;
        // 最新的比以前的短，说明聊天可能被旧页面覆盖过
        const shrunk = (latest.messages ?? 0) < most;
        const longest = shrunk ? group.find(item => item.messages === most) : null;
        const box = el('div', { class: 'ccm-chat' }, row(latest));
        if (older.length) {
            const open = state.expanded.has(id);
            box.append(el('button', {
                type: 'button', class: `ccm-more${shrunk ? ' ccm-warn' : ''}`, 'aria-expanded': String(open),
                onclick: () => { open ? state.expanded.delete(id) : state.expanded.add(id); render(); },
            }, `${open ? '收起' : '展开'}这个聊天的另外 ${older.length} 份`, shrunk && `，其中有一份更长（${most} 条）`));
            if (open) box.append(...older.map(item => row(item, { child: true, longest: item === longest })));
        }
        nodes.push(box);
    }
    if (chats.size > state.limit) {
        nodes.push(el('button', { type: 'button', class: 'ccm-more', onclick: () => { state.limit += PAGE; render(); } },
            `再显示一些（还有 ${chats.size - state.limit} 个聊天）`));
    }
    if (!chats.size && state.dirFound) {
        const hint = hidden ? `有 ${hidden} 份只有开场白，取消上面的勾选就能看到`
            : state.scope === 'current' ? '可以切到“全部角色”再找找，旧备份有时认不出归属' : '换个关键词试试';
        nodes.push(el('div', { class: 'ccm-empty' }, '这里没有备份', el('br'), hint));
    }
    root.querySelector('.ccm-list').replaceChildren(...nodes);
    renderFooter();
}

function renderFooter() {
    const footer = root.querySelector('.ccm-footer');
    const chosen = state.items.filter(item => state.selected.has(item.file));
    footer.hidden = !chosen.length;
    if (!chosen.length) return;
    footer.replaceChildren(
        el('span', {}, `已选 ${chosen.length} 份，${formatSize(chosen.reduce((sum, item) => sum + item.size, 0))}`),
        el('button', { type: 'button', class: 'menu_button', onclick: () => { state.selected.clear(); render(); } }, '取消选择'),
        el('button', { type: 'button', class: 'menu_button', onclick: () => toggleLock(chosen.filter(i => !i.locked), true) }, '锁定'),
        el('button', { type: 'button', class: 'menu_button', onclick: () => importItems(chosen) }, '导入'),
        el('button', { type: 'button', class: 'menu_button', onclick: () => deleteItems(chosen) }, '删除'));
}

// ---------- 操作 ----------

async function toggleLock(items, lock) {
    if (!lock) {
        const lost = items.some(item => !item.original);
        const lines = ['解除锁定？'];
        if (lost) lines.push('酒馆已经清掉了原来的那份。解锁后会把它放回备份文件夹，以后可能再次被清理。');
        if (!await choose(lines, [{ label: '解除锁定', value: true }])) return;
    }
    let done = 0;
    for (const item of items) {
        try {
            await api(lock ? 'lock' : 'unlock', { file: item.file });
            done++;
        } catch (error) {
            fail(error);
        }
    }
    if (done) toastr.success(lock ? `已锁定 ${done} 份。酒馆清理旧备份时不会删掉它，跟能不能导入无关。` : `已解除锁定 ${done} 份`);
    state.selected.clear();
    await load();
}

async function deleteItems(items) {
    const targets = items.filter(canDelete);
    const kept = items.length - targets.length;
    if (!targets.length) {
        toastr.warning('选中的都受保护，不能删：锁定的，以及每个聊天最新和最长的一份');
        return;
    }
    const size = formatSize(targets.reduce((sum, item) => sum + item.size, 0));
    const lines = [`永久删除 ${targets.length} 份备份（${size}）？`, '删除后不能恢复。正在用的聊天不受影响。'];
    if (kept) lines.push(`另外 ${kept} 份受保护，会自动跳过。`);
    if (!await choose(lines, [{ label: `删除 ${targets.length} 份`, value: true }])) return;
    try {
        const result = await api('delete', { files: targets.map(item => item.file) });
        toastr.success(`已删除 ${result.deleted} 份，腾出 ${formatSize(result.bytes)}${result.skipped ? `，跳过 ${result.skipped} 份` : ''}`);
        state.selected.clear();
    } catch (error) {
        fail(error);
    }
    await load();
}

/** 群聊备份只进群聊，单人备份只进角色卡；原群聊已删除的两边都可以 */
function fits(item, target) {
    return target.groupId ? !!(item.owner.groupId || item.groupChat) : !item.owner.groupId;
}

/** 备份原本所属的角色或群聊，找不到返回 null */
function ownTarget(item) {
    const { characters, groups } = ctx();
    if (item.owner.groupId) {
        const group = groups.find(g => String(g.id) === item.owner.groupId);
        return group ? { groupId: String(group.id), name: group.name } : null;
    }
    if (item.groupChat) return null;
    const card = characters.find(c => c.avatar === item.owner.avatars[0]);
    return card ? { avatar: card.avatar, name: card.name } : null;
}

/** 决定每份备份导入到哪里，返回 [{ item, target }] 或 null */
async function planImport(items) {
    const opened = currentTarget();
    const current = opened && items.every(item => fits(item, opened)) ? opened : null;
    const toCurrent = () => items.map(item => ({ item, target: current }));
    const count = items.length > 1 ? `选中的 ${items.length} 份` : '这份';
    const notice = '会新建一份聊天，不会覆盖现有聊天。';

    if (current && items.every(item => belongsToCurrent(item, current))) {
        return await choose([`把${count}备份导入“${current.name}”？`, notice], [{ label: '导入', value: true }]) ? toCurrent() : null;
    }

    const lines = [];
    const buttons = [];
    if (items.every(ownTarget)) {
        const names = [...new Set(items.map(item => ownTarget(item).name))];
        lines.push(`${count}备份属于“${names.slice(0, 3).join('、')}”${names.length > 3 ? '等' : ''}${opened ? `，现在打开的是“${opened.name}”` : ''}。`);
        buttons.push({ label: '导入到原来的位置', value: 'own' });
    } else if (current) {
        lines.push(`${count}备份里有不能确定归属的，请先预览确认是不是“${current.name}”的聊天。`);
    }
    if (current) buttons.push({ label: `导入到“${current.name}”`, value: 'current' });
    if (!buttons.length) {
        toastr.warning('请先打开要导入的角色或群聊。群聊备份只能导入群聊，单人备份只能导入角色。');
        return null;
    }
    const answer = await choose([...lines, notice], buttons);
    if (answer === 'own') return items.map(item => ({ item, target: ownTarget(item) }));
    return answer === 'current' ? toCurrent() : null;
}

function sameTarget(a, b) {
    return !!a && !!b && a.avatar === b.avatar && a.groupId === b.groupId;
}

async function importItems(items) {
    const plan = await planImport(items);
    if (!plan) return;

    const done = [];
    for (const { item, target } of plan) {
        try {
            const { chat } = await api('import', { file: item.file, ...target });
            if (target.groupId) {
                // 页面里的群聊资料也要加上，不然下次保存会把新聊天从列表里挤掉
                const group = ctx().groups.find(g => String(g.id) === target.groupId);
                if (group && !group.chats.includes(chat)) group.chats.push(chat);
            }
            done.push({ target, chat });
        } catch (error) {
            fail(error);
        }
    }
    if (!done.length) return;
    state.selected.clear();
    render();

    const single = done.length === 1 ? done[0] : null;
    if (single && sameTarget(currentTarget(), single.target)) {
        const open = await choose(['导入好了，现在打开这份聊天吗？', single.chat], [{ label: '打开', value: true }]);
        // 等待确认时可能已经换了角色，再核对一次
        if (open && sameTarget(currentTarget(), single.target)) {
            close();
            document.getElementById('select_chat_cross')?.click();
            if (single.target.groupId) await ctx().openGroupChat(ctx().groupId, single.chat);
            else await ctx().openCharacterChat(single.chat);
            return;
        }
    } else {
        toastr.success(`已导入 ${done.length} 份到：${[...new Set(done.map(d => d.target.name))].join('、')}`);
    }
    if (currentTarget()) await displayPastChats();
}

async function showPreview(item) {
    const { callGenericPopup, POPUP_TYPE } = ctx();
    const list = el('div', { class: 'ccm-messages' });
    const more = el('button', { type: 'button', class: 'ccm-more' }, '看更早的 10 条');
    let before;
    const loadMore = async () => {
        more.disabled = true;
        try {
            const data = await api('preview', { file: item.file, before, count: 10 });
            before = data.start;
            list.prepend(...data.messages.map(message => el('div', { class: `ccm-message${message.user ? ' ccm-user' : ''}` },
                el('b', {}, `#${message.index} ${message.name}`), el('div', {}, message.text))));
            more.hidden = data.start === 0;
        } catch (error) {
            fail(error);
        }
        more.disabled = false;
    };
    more.addEventListener('click', loadMore);
    await loadMore();
    if (before === undefined) return;
    const popup = callGenericPopup(el('div', { class: 'ccm-preview' },
        el('h3', {}, `${item.owner.label} · ${item.rounds ?? 0} 回合`), more, list),
    POPUP_TYPE.TEXT, '', { wide: true, large: true, allowVerticalScrolling: true, okButton: '关闭' });
    // 直接停在最后一句
    setTimeout(() => list.parentElement.scrollIntoView({ block: 'end' }), 250);
    await popup;
}

async function saveKeep(event) {
    const input = event.target;
    try {
        const { keep } = await api('set-keep', { keep: Number(input.value) });
        toastr.success(`每个聊天留最新 ${keep} 份`);
    } catch (error) {
        fail(error);
    }
    await load();
}

async function editDir() {
    const { callGenericPopup, POPUP_TYPE } = ctx();
    const content = el('div', { class: 'ccm-dialog' },
        el('p', {}, '备份文件夹的完整路径'), el('p', {}, '留空就用酒馆默认的位置。'));
    const value = await callGenericPopup(content, POPUP_TYPE.INPUT, state.dir, { okButton: '保存', cancelButton: '取消' });
    if (typeof value !== 'string') return;
    if (value.trim() === state.dir) return;
    try {
        await api('set-dir', { dir: value });
        await load();
    } catch (error) {
        fail(error);
    }
}

// ---------- 界面 ----------

function build() {
    const scope = (value, label) => el('button', {
        type: 'button', 'data-scope': value, onclick: () => { state.scope = value; state.limit = PAGE; render(); },
    }, label);
    let timer;
    root = el('div', { id: 'ccm_root', role: 'dialog', 'aria-label': '管理缓存聊天', hidden: true },
        el('div', { class: 'ccm-panel' },
            el('div', { class: 'ccm-head' },
                el('div', { class: 'ccm-heading' }, el('b', {}, '管理缓存聊天'), el('small', { class: 'ccm-version' })),
                el('label', { class: 'ccm-keep', title: '酒馆清理旧备份时，每个聊天至少留住最新的这么多份' },
                    '每个聊天留',
                    el('input', { type: 'number', class: 'text_pole', min: '1', max: '50', step: '1', value: '10', inputMode: 'numeric', 'aria-label': '每个聊天留几份', onchange: saveKeep }),
                    '份'),
                iconButton('fa-folder-open', '备份文件夹位置', editDir),
                iconButton('fa-rotate', '刷新', () => { showVersion(); load(); }),
                iconButton('fa-xmark', '关闭', close)),
            el('div', { class: 'ccm-notice', role: 'status', hidden: true }),
            el('div', { class: 'ccm-tools' },
                el('div', { class: 'ccm-scope' }, scope('current', '当前角色'), scope('all', '全部角色')),
                el('input', {
                    type: 'search', class: 'text_pole', placeholder: '搜索角色、最后一句、日期',
                    oninput: event => {
                        clearTimeout(timer);
                        timer = setTimeout(() => { state.search = event.target.value; state.limit = PAGE; render(); }, 200);
                    },
                }),
                el('label', { class: 'ccm-short' },
                    el('input', { type: 'checkbox', checked: true, onchange: event => { state.hideShort = event.target.checked; render(); } }),
                    el('span', {}, '隐藏只有开场白的')),
                el('label', { class: 'ccm-short' },
                    el('input', { type: 'checkbox', checked: settings().autoName, onchange: event => { settings().autoName = event.target.checked; ctx().saveSettingsDebounced(); } }),
                    el('span', {}, '新聊天自动命名')),
                el('button', { type: 'button', class: 'menu_button ccm-clean', onclick: selectOld }, '选中可清理的旧备份')),
            el('div', { class: 'ccm-list' }),
            el('div', { class: 'ccm-footer', hidden: true })));
    root.addEventListener('keydown', event => {
        if (event.key === 'Escape') { event.stopPropagation(); close(); }
    });
    document.body.append(root);
}

/** 美化主题的背景常是半透明的，按文字深浅垫一层底色，保证看得清 */
function applyBase() {
    const rgb = getComputedStyle(document.body).color.match(/[\d.]+/g)?.map(Number) ?? [255, 255, 255];
    const light = (rgb[0] * 299 + rgb[1] * 587 + rgb[2] * 114) / 1000 > 128;
    root.style.setProperty('--ccm-base', light ? '#1b1b20' : '#f6f5f2');
}

function open() {
    if (!root) build();
    applyBase();
    state.open = true;
    state.scope = currentTarget() ? 'current' : 'all';
    state.limit = PAGE;
    state.selected.clear();
    state.expanded.clear();
    state.items = [];
    root.hidden = false;
    render();
    root.querySelector('.ccm-list').replaceChildren(el('div', { class: 'ccm-empty' }, '正在读取备份'));
    showVersion();
    load();
}

function close() {
    state.open = false;
    if (root) root.hidden = true;
}

// ---------- 自动命名 ----------

function settings() {
    const all = ctx().extensionSettings;
    all.chatCacheManager ??= { autoName: true };
    return all.chatCacheManager;
}

/** 酒馆默认的名字才改，用户自己起的名字不动 */
function isDefaultName(name) {
    return /(^| - )\d{4}-\d{1,2}-\d{1,2} ?@ ?\d{1,2}h ?\d{1,2}m ?\d{1,2}s( ?\d+ms)?$/.test(name);
}

/**
 * 群聊备份靠聊天名对应。旧聊天文件丢失后酒馆会用旧名重建空聊天，这时改名会让旧备份失联。
 * 正常新建的聊天，名字里的时间和开场白的时间是一致的。
 */
function isReallyNew(name) {
    const m = name.match(/(\d{4})-(\d{1,2})-(\d{1,2}) ?@ ?(\d{1,2})h ?(\d{1,2})m ?(\d{1,2})s/);
    if (!m) return false;
    const time = new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
    const first = timestampToMoment(ctx().chat[0]?.send_date);
    return first.isValid() && Math.abs(first.valueOf() - time) < 5 * 60 * 1000;
}

let pending = null;
let nameTimer;
let naming = false;

function currentChatKey() {
    const target = currentTarget();
    const chatId = ctx().chatId;
    return target && chatId ? { ...target, chatId: String(chatId) } : null;
}

const sameChat = (a, b) => sameTarget(a, b) && a.chatId === b.chatId;
const busy = () => isChatSaving || is_send_press || is_group_generating || !!document.getElementById('send_textarea')?.value || !!document.querySelector('#curEditTextarea, dialog[open]')
    || document.body.dataset.generating === 'true';

async function nameNewChat() {
    if (naming || !pending || !settings().autoName) return;
    const job = pending;
    if (!sameChat(job, currentChatKey())) { pending = null; return; }
    // 正在保存、生成、编辑、打字或有弹窗就先不动，过一会儿再试
    if (busy()) {
        job.tries = (job.tries ?? 0) + 1;
        if (job.tries <= 20) nameTimer = setTimeout(nameNewChat, 3000);
        return;
    }
    naming = true;
    try {
        const { names } = await api('chat-names', job.groupId ? { groupId: job.groupId } : { avatar: job.avatar });
        if (!names.includes(job.chatId)) return;
        const role = Array.from(job.name.replace(/[/?<>\\:*|"\x00-\x1f]/g, '').trim() || '聊天').slice(0, 40).join('').trim();
        const numbers = names.filter(name => name.startsWith(`${role} `))
            .map(name => Number(name.slice(role.length + 1).match(/^(\d+) - \d{4}-/)?.[1] ?? 0));
        const p = value => String(value).padStart(2, '0');
        const now = new Date();
        const time = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(now.getHours())}h${p(now.getMinutes())}m${p(now.getSeconds())}s`;
        // 查询期间可能已经切走或开始生成
        if (!sameChat(job, currentChatKey()) || busy()) return;
        pending = null;
        const context = ctx();
        await renameGroupOrCharacterChat({
            characterId: job.groupId ? undefined : context.characterId,
            groupId: job.groupId ? context.groupId : undefined,
            oldFileName: job.chatId,
            newFileName: `${role} ${Math.max(0, ...numbers) + 1} - ${time}`,
            loader: false,
        });
    } catch (error) {
        // 自动命名失败不影响聊天，不打扰用户
        console.warn('[聊天缓存管理] 自动命名没有完成', error);
    } finally {
        naming = false;
    }
}

function watchChats() {
    const { eventSource, eventTypes } = ctx();
    const later = () => {
        if (!pending) return;
        pending.tries = 0;
        clearTimeout(nameTimer);
        nameTimer = setTimeout(nameNewChat, 2500);
    };
    // 用户说出第一句话才算开始聊；只点开看看的角色不改名
    eventSource.on(eventTypes.MESSAGE_SENT, () => {
        const key = currentChatKey();
        const spoken = ctx().chat.filter(message => message.is_user && !message.is_system).length;
        if (!key || spoken !== 1 || !isDefaultName(key.chatId)) return;
        if (key.groupId && !isReallyNew(key.chatId)) return;
        pending = key;
        later();
    });
    eventSource.on(eventTypes.GENERATION_ENDED, later);
    eventSource.on(eventTypes.GENERATION_STOPPED, later);
    // 把聊天名写进聊天信息，以后每份备份都带着它；随下一次保存写入，不额外触发保存
    eventSource.on(eventTypes.CHAT_CHANGED, () => {
        const { chatId, chatMetadata } = ctx();
        if (chatId && chatMetadata) chatMetadata.ccm_chat = String(chatId);
    });
}

function addButton() {
    const search = document.getElementById('select_chat_search');
    if (!search || document.getElementById('ccm_open')) return;
    search.before(el('div', { id: 'ccm_open', class: 'menu_button menu_button_icon', title: '管理缓存聊天', onclick: open },
        el('i', { class: 'fa-solid fa-box-archive' }), el('span', {}, '管理缓存聊天')));
}

addButton();
watchChats();
// 告诉服务端开始照看备份；没装服务端时不打扰，打开面板才提示
api('ping').catch(() => { });
