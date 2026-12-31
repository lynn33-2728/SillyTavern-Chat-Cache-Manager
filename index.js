// 聊天缓存管理 - SillyTavern 前端扩展
import { displayPastChats } from '/script.js';

const API = '/api/plugins/chat-cache-manager';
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
    toastr.error(error.message === 'NO_PLUGIN' ? '服务端插件没有运行' : error.message, '聊天缓存管理');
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
        const text = `${item.owner.label} ${item.name} ${item.lastText} ${item.file} ${formatTime(item)}`.toLowerCase();
        if (!words.every(word => text.includes(word))) return false;
        if (state.hideShort && item.messages <= 1 && !item.locked && !item.broken) {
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
            el('div', { class: 'ccm-meta' }, `${formatTime(item)} · ${formatSize(item.size)}`),
            el('div', { class: 'ccm-last' }, item.lastText ? `${item.lastName}：${item.lastText}` : '没有可显示的消息')),
        el('div', { class: 'ccm-actions' },
            iconButton(item.locked ? 'fa-lock' : 'fa-lock-open', item.locked ? '解除锁定' : '锁定：另存一份，酒馆清理旧备份时不会删掉', () => toggleLock([item], !item.locked)),
            iconButton('fa-file-import', '导入，恢复成一份新聊天', () => importItems([item]))));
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
        el('span', {}, `已选 ${chosen.length} 份`),
        el('button', { type: 'button', class: 'menu_button', onclick: () => { state.selected.clear(); render(); } }, '取消选择'),
        el('button', { type: 'button', class: 'menu_button', onclick: () => toggleLock(chosen.filter(i => !i.locked), true) }, '锁定'),
        el('button', { type: 'button', class: 'menu_button', onclick: () => importItems(chosen) }, '导入'));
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
                el('b', {}, '管理缓存聊天'),
                iconButton('fa-folder-open', '备份文件夹位置', editDir),
                iconButton('fa-rotate', '刷新', load),
                iconButton('fa-xmark', '关闭', close)),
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
                    el('span', {}, '隐藏只有开场白的'))),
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
    load();
}

function close() {
    state.open = false;
    if (root) root.hidden = true;
}

function addButton() {
    const search = document.getElementById('select_chat_search');
    if (!search || document.getElementById('ccm_open')) return;
    search.before(el('div', { id: 'ccm_open', class: 'menu_button menu_button_icon', title: '管理缓存聊天', onclick: open },
        el('i', { class: 'fa-solid fa-box-archive' }), el('span', {}, '管理缓存聊天')));
}

addButton();
