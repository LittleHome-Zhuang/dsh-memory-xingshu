# 手机本机 DSH 安装指南（dsh-go 本机模式）

本指南用于把 `dsh-memory-xingshu`（0.4.0）装进**手机本机运行的 DSH**。
电脑上的 DSH 与手机上的 DSH 各用各的记忆库，两边数据**不互相同步**。

## 前置条件

- 手机本机的 DSH 为 0.3.x（Cordis bundle 插件）。
- DSH 宿主使用的 Node ≥ 22.5，且内置 `node:sqlite`（Windows/Linux 官方包自带）。
  在 dsh-go 的 Ubuntu 终端里检查：

  ```sh
  node -v
  node -e "import('node:sqlite').then(() => console.log('sqlite ok'))"
  ```

  必须输出 `sqlite ok` 且版本不低于 v22.5。

## 1. 把安装包传到手机

安装包在电脑上：`D:\dsh-workspace\dist\dsh-memory-xingshu-0.4.0.tgz`
（另有按文件夹打包的 `dsh-memory-xingshu-0.4.0.zip`，也可直接从 GitHub 仓库拉取源码）。

可选方式：

- **USB / adb**（Android）：

  ```sh
  adb push D:\dsh-workspace\dist\dsh-memory-xingshu-0.4.0.tgz /sdcard/Download/
  ```

  然后在手机 Ubuntu 终端把它拷进 Linux 目录（dsh-go 若挂载了共享存储，通常是 `/sdcard` 或 `/mnt/sdcard`，以实际为准）：

  ```sh
  cp /sdcard/Download/dsh-memory-xingshu-0.4.0.tgz ~/
  ```

- **手机浏览器下载 / 文件管理器**：把 tgz 传到手机「下载」目录，再在 Ubuntu 终端里从共享存储复制。
- **局域网 HTTP**（不需要数据线，电脑与手机同一 Wi-Fi）：

  在电脑上：

  ```powershell
  cd D:\dsh-workspace\dist
  python -m http.server 8000
  ```

  在手机 Ubuntu 终端：

  ```sh
  curl -O http://<电脑IP>:8000/dsh-memory-xingshu-0.4.0.tgz
  ```

  （电脑防火墙需放行 8000；只需要临时开启，传完关闭。）

## 2. 解压到手机 DSH 可读目录

```sh
mkdir -p ~/dsh-bundles/dsh-memory-xingshu
tar -xzf ~/dsh-memory-xingshu-0.4.0.tgz -C ~/dsh-bundles/dsh-memory-xingshu --strip-components=1
ls ~/dsh-bundles/dsh-memory-xingshu/package.json
```

`ls` 能看到 `package.json` 即正确（tarball 的顶层 `package/` 已用 `--strip-components=1` 去掉）。

## 3. 安装到手机 DSH 的当前 profile

任选其一：

- **Web GUI**：在手机 DSH 页面进入 **插件（Plugins）→ 添加插件（Add plugin）→ 本地目录**，
  填 `~/dsh-bundles/dsh-memory-xingshu` 的绝对路径（例如 `/home/ubuntu/dsh-bundles/dsh-memory-xingshu`）。
- **让手机上的 DSH 助手安装**：在手机 DSH 会话里把安装目录告诉它，让它用
  `plugin_manager` 的 `install_bundle` 安装该绝对路径。

安装后确认插件 `dsh-memory-xingshu` 已启用、行为 `active`（插件管理器列表里看到它即可），
**不要**手工再往 profile 的 `cordis.patch.yml` 里插一行 `memory-xingshu`（重复 id 会导致加载失败）。

## 4. 验证

1. 新开一个手机会话，查看工具列表中有 `memory_search` 等 6 个工具；或执行 `/memory status`。
2. 手机浏览器打开本机面板：`http://127.0.0.1:4399`，或先访问：

   ```sh
   curl -s http://127.0.0.1:4399/api/health
   ```

   期望返回 `{"ok":true,...}`。
3. 默认数据目录在手机上的 `~/.dsh/xingshu-memory`（即 `dataDir` 缺省值）。
   面板与工具都指向这份本地库，不与电脑的 `C:\Users\45432\.dsh\xingshu-memory` 共享。
   若从 0.3.0 的 `dsh-memory-xingxi` 升级，可先停用旧插件，再把 `~/.dsh/xingxi-memory`
   软链或移动到 `~/.dsh/xingshu-memory`，即可沿用原有记忆库。

## 5. 常见问题

- **端口 4399 已被占用**：面板会启动失败但不影响记忆工具。
  可在 `~/.dsh/xingshu-memory/memory-config.json` 里设置 `"ui":{"port":4400}`（`memory-config.json`
  不存在时新建该目录与文件），或在 profile 里给插件行的 config 覆盖 `ui.port`，
   然后重启 DSH / 重载插件。面板只监听 `127.0.0.1`，不要改成 `0.0.0.0`。
- **`node:sqlite` 不可用**：说明该 DSH 宿主的 Node 低于 22.5 或未带 SQLite 模块。
  升级/重装 dsh-go 自带的 Node 后再安装本插件；插件零第三方依赖，不需要 `npm install`。
- **安装后当前会话看不到新工具**：新建一个会话；已有会话的工具清单不刷新。
- **手机锁屏 / 后台后记忆写入停顿**：请把 dsh-go 加入系统的电池白名单/允许后台运行
  （Android 可能冻结后台 Node 进程）。
- **需要外网/局域网访问面板**：当前面板无鉴权，手机本机模式保持 `127.0.0.1` 即可；
  若有电脑 dsh-go 远程连这台手机的需求，请先给面板加 token 或反向代理鉴权再暴露端口。
