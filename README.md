# SillyTavern 聊天缓存管理

在【聊天记录】里加一个【管理缓存聊天】按钮，用来查看、预览、锁定、导入酒馆自动备份的聊天。

需要装两次，两次用**同一个仓库地址**：一次装前端，一次装服务端。只装一半用不了。

## 第一步：装前端

酒馆里打开【扩展】→【安装扩展】，粘贴 `https://github.com/lynn33-2728/SillyTavern-Chat-Cache-Manager`，安装。

## 第二步：装服务端

以 Termux 为例，先停掉酒馆，再逐行运行：

```bash
cd ~/SillyTavern
git clone https://github.com/lynn33-2728/SillyTavern-Chat-Cache-Manager plugins/chat-cache-manager
sed -i 's/^enableServerPlugins:.*/enableServerPlugins: true/' config.yaml
grep '^enableServerPlugins:' config.yaml
```

最后一行应显示 `enableServerPlugins: true`。然后重新启动酒馆，刷新页面。

酒馆不在 `~/SillyTavern` 的话，把第一行换成实际位置。

## 使用

- 默认只显示当前角色的备份，可以切到“全部角色”。
- 点文字：预览最后 10 条，可以继续往前翻。
- 点锁：另存一份，酒馆清理旧备份时不会删掉它。锁不锁都能导入。
- 点导入：新建一份聊天，不会覆盖现有聊天。群聊备份导入群聊，单人备份导入角色。
- 每个聊天留 N 份（默认 10，可填 1–50）：酒馆默认同一角色的所有聊天共用 50 份，新聊天会挤掉旧聊天。插件会在旧备份快被挤掉前移到 `data/default-user/chat-cache-manager/kept`，给每个聊天留住最新的 N 份和最长的一份；移过去的备份超出 N 份会自动清理。需要开着酒馆网页才会照看。
- 选中可清理的旧备份：一次选好当前列表里超出 N 份的，确认后永久删除。锁定的、每个聊天最新和最长的一份都不会删。只有开场白的不算聊天，可以删。
- 新聊天自动命名：你发出第一句话后才命名，只点开看看的不改。格式是“角色名 序号 - 时间”，可以随时自己改名，也可以取消勾选。只改酒馆默认的名字，不动你自己起的。
- “其中有一份更长”：最新备份比以前的短，聊天可能被覆盖或删过。

锁定的备份在 `data/default-user/chat-cache-manager/locked`，保管的在旁边的 `kept`，卸载时别删，除非确定不要。

## 更新

前端在【管理扩展】里更新。服务端运行 `git -C ~/SillyTavern/plugins/chat-cache-manager pull`，再重启酒馆。

## 还没有的功能

聊天变短时自动锁定。
