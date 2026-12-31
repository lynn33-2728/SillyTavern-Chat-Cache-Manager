// 前端和服务端共用的解析规则，两边算出来的结果才会一致

export const BACKUP_RE = /^(?:group_)?chat_(.*)_(\d{8}-\d{6})\.jsonl$/;
export const DEFAULT_KEEP = 10;

export function parse(line) {
    try {
        const value = JSON.parse(line);
        return value && typeof value === 'object' ? value : null;
    } catch {
        return null;
    }
}

export function cleanFileName(name) {
    return String(name).replace(/[/?<>\\:*|"\x00-\x1f\x80-\x9f]/g, '').replace(/[. ]+$/, '').trim();
}

export function stamp(date = new Date()) {
    const p = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}h${p(date.getMinutes())}m${p(date.getSeconds())}s`;
}

/** 去掉隐藏思考、脚本和 HTML 标签，只留能看的文字 */
export function cleanText(raw) {
    const source = String(raw ?? '');
    const text = source
        .replace(/<(think|thinking|script|style|UpdateVariable)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<\/?[a-z][^<>]*>/gi, ' ')
        .replace(/[ \t]+/g, ' ')
        .replace(/\s*\n\s*/g, '\n')
        .trim();
    return text || source.trim();
}

export function tail(text, length) {
    const chars = Array.from(text);
    return chars.length > length ? '…' + chars.slice(-length).join('') : text;
}

/** 手机用局域网地址打开时，浏览器不提供加密接口，所以自己算 */
export function sha256(text) {
    const bytes = new TextEncoder().encode(text);
    const primes = [];
    for (let n = 2; primes.length < 64; n++) if (primes.every(p => n % p)) primes.push(n);
    const fraction = value => ((value % 1) * 2 ** 32) | 0;
    const k = primes.map(p => fraction(Math.cbrt(p)));
    const hash = primes.slice(0, 8).map(p => fraction(Math.sqrt(p)));
    const data = new DataView(new ArrayBuffer(((bytes.length + 72) >> 6) << 6));
    bytes.forEach((byte, i) => data.setUint8(i, byte));
    data.setUint8(bytes.length, 0x80);
    data.setUint32(data.byteLength - 8, Math.floor(bytes.length / 2 ** 29));
    data.setUint32(data.byteLength - 4, bytes.length << 3);
    const rotate = (x, n) => (x >>> n) | (x << (32 - n));
    const w = new Int32Array(64);
    for (let offset = 0; offset < data.byteLength; offset += 64) {
        for (let i = 0; i < 64; i++) {
            if (i < 16) { w[i] = data.getInt32(offset + i * 4); continue; }
            const s0 = rotate(w[i - 15], 7) ^ rotate(w[i - 15], 18) ^ (w[i - 15] >>> 3);
            const s1 = rotate(w[i - 2], 17) ^ rotate(w[i - 2], 19) ^ (w[i - 2] >>> 10);
            w[i] = w[i - 16] + s0 + w[i - 7] + s1;
        }
        let [a, b, c, d, e, f, g, h] = hash;
        for (let i = 0; i < 64; i++) {
            const t1 = (h + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + ((e & f) ^ (~e & g)) + k[i] + w[i]) | 0;
            const t2 = ((rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
            [h, g, f, e, d, c, b, a] = [g, f, e, (d + t1) | 0, c, b, a, (t1 + t2) | 0];
        }
        [a, b, c, d, e, f, g, h].forEach((value, i) => { hash[i] = (hash[i] + value) | 0; });
    }
    return hash.map(value => (value >>> 0).toString(16).padStart(8, '0')).join('');
}

/** 备份文件名里的角色标识：旧版全变下划线，新版对中文名追加哈希 */
export function keysFor(name) {
    const legacy = cleanFileName(name).replace(/[^a-z0-9]/gi, '_').toLowerCase();
    if (!/[^\x20-\x7E]/.test(name)) {
        return [{ key: legacy, exact: true }];
    }
    const hash = sha256(name).slice(0, 8);
    return [{ key: legacy, exact: false }, { key: `${legacy}_${hash}`, exact: true }];
}

/** 从文件内容提取列表要用的信息；digest 用来给没有校验码的旧聊天生成标识 */
export function summarize(content, digest) {
    const lines = content.split('\n').filter(line => line.trim());
    if (!lines.length) return { broken: true };

    const header = parse(lines[0]);
    if (!header) return { broken: true };
    const hasHeader = !('mes' in header);
    const messages = hasHeader ? lines.slice(1) : lines;

    // 你说一句、角色回一句算一个回合。连续发几句再回复，也只算一个回合。
    let rounds = 0;
    let waiting = false;
    for (const line of messages) {
        // 消息正文里的引号会被转义，所以这样匹配不会误判
        if (line.includes('"is_system":true')) continue;
        if (line.includes('"is_user":true')) {
            waiting = true;
        } else if (waiting) {
            rounds++;
            waiting = false;
        }
    }

    let name = '';
    for (const line of messages) {
        if (line.includes('"is_user":true') || line.includes('"is_system":true')) continue;
        name = String(parse(line)?.name ?? '');
        if (name) break;
    }
    if (!name && header.character_name && header.character_name !== 'unused') {
        name = String(header.character_name);
    }

    const last = messages.length ? parse(messages[messages.length - 1]) : null;
    const chatId = header.chat_metadata?.integrity
        || digest(`${header.create_date ?? ''}|${name}|${messages[0] ?? ''}`);

    return {
        name,
        chatId: String(chatId),
        // 前端扩展写进聊天信息里的聊天名，旧备份没有
        chatName: String(header.chat_metadata?.ccm_chat ?? ''),
        messages: messages.length,
        rounds,
        // 旧版酒馆的群聊文件没有文件头，第一条消息带群聊标记
        groupChat: !hasHeader || !!messages[0]?.includes('"is_group":true'),
        broken: messages.length > 0 && !last,
        lastName: last ? String(last.name ?? '') : '',
        lastText: last ? tail(cleanText(last.mes), 160) : '',
    };
}

/** 只有开场白，用户一句话都没说过 */
export function isGreeting(item) {
    return !item.broken && (item.messages === 0 || (item.messages === 1 && item.lastName === item.name));
}

/** 每个聊天最新的 count 份；如果以前有更长的，那份也算。只有开场白的不算聊天 */
export function keepers(files, count = 1) {
    const chats = new Map();
    for (const [file, item] of Object.entries(files)) {
        if (item.broken || isGreeting(item)) continue;
        const id = `${item.key}|${item.chatId}`;
        if (!chats.has(id)) chats.set(id, []);
        chats.get(id).push({ file, ...item });
    }
    const keep = new Set();
    for (const group of chats.values()) {
        group.sort((a, b) => b.mtime - a.mtime || (a.file < b.file ? 1 : -1));
        const longest = group.reduce((a, b) => (b.messages > a.messages ? b : a));
        group.slice(0, count).forEach(item => keep.add(item.file));
        keep.add(longest.file);
    }
    return keep;
}

/** 从后往前取几条消息 */
export function previewOf(content, before, limit) {
    const lines = content.split('\n').filter(line => line.trim());
    const first = parse(lines[0] ?? '');
    const messages = first && !('mes' in first) ? lines.slice(1) : lines;
    const count = Math.min(Math.max(Number(limit) || 10, 1), 50);
    const end = Number.isInteger(before) ? Math.min(Math.max(before, 0), messages.length) : messages.length;
    const start = Math.max(0, end - count);
    return {
        start,
        total: messages.length,
        messages: messages.slice(start, end).map((line, i) => {
            const message = parse(line);
            return {
                index: start + i,
                name: String(message?.name ?? ''),
                user: !!message?.is_user,
                text: message ? cleanText(message.mes) : '[这一条已损坏]',
            };
        }),
    };
}

/** 把备份整理成一份能独立使用的新聊天 */
export function buildImport(content, { toGroup, name, integrity }) {
    const lines = content.split('\n').filter(line => line.trim());
    if (!lines.length || lines.some(line => !parse(line))) {
        throw Object.assign(new Error('这份备份里有损坏的内容，没有导入'), { status: 400 });
    }
    const first = parse(lines[0]);
    const headless = 'mes' in first;
    const header = headless ? { user_name: 'unused', character_name: 'unused' } : first;
    const messages = headless ? lines : lines.slice(1);
    // 换新的校验码，让它成为独立的聊天
    header.chat_metadata = { ...(header.chat_metadata ?? {}), integrity };
    const role = Array.from(cleanFileName(name) || '聊天').slice(0, 40).join('');
    const title = `${role} - 恢复${summarize(content, () => '').rounds}回合`;

    // 旧版酒馆的群聊不能有文件头，否则会多出一条空消息；原来有才保留
    if (toGroup) return { title, data: (headless ? messages : [JSON.stringify(header), ...messages]).join('\n') };
    // 单人聊天里带群聊标记的话，酒馆会拒绝保存，所以要去掉
    const single = messages.map(line => {
        if (!line.includes('"is_group"')) return line;
        const message = parse(line);
        delete message.is_group;
        return JSON.stringify(message);
    });
    return { title, data: [JSON.stringify(header), ...single].join('\n') };
}
