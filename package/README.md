# 发布 VS Code 扩展

从扩展仓库根目录运行命令。服务端是 `server` 子模块，版本来源为 `server/VERSION`。变更日志只维护 `server/changelog.md`，扩展根目录的 `changelog.md` 由 `npm run sync` 同步。`npm run sync` 只更新扩展文件，不会更新子模块或修改服务端版本。

## 日常开发

在新检出中初始化锁定的子模块，按服务端说明构建本机宿主。已有修改的工作区先核对 `git submodule status`，避免覆盖本地开发分支。

```sh
git submodule update --init --recursive
cd server
luamake
cd ..
npm run sync
npm run package
```

需要 Node.js 24、npm、Git、tar 和 PATH 中的 `vsce`（由 `@vscode/vsce` 提供）。已有宿主时可直接打包。

- `npm run sync` 调用宿主的 `--build-config` 更新 VS Code 设置、英中译文、两份目录 Schema 和清单版本。更新语义着色映射，保留扩展命令和手写译文。需要同步仓库内的文件时才单独运行。
- `npm run package` 在独立临时目录中重新生成设置、英中语言文件、目录 Schema 和语义着色映射，将服务端变更日志写入包内的 `changelog.md` 和 `server/changelog.md`，再按两个锁文件安装依赖并构建客户端、Addon 管理界面。Lua 手册取自扩展 Git 索引锁定的文档子模块提交。输出在 `publish/`，不提交、不打标签、不发布。交叉编译时显式传入目标，例如 `npm run package -- --target darwin-x64`，宿主须已为该目标构建。
- [市场版本规则](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#prerelease-extensions)仅接受三段数字。开发版 `4.0.0-dev` 的本地 VSIX 文件名保留完整版本，扩展元数据为 `4.0.0`，包内服务仍显示 `4.0.0-dev`。开发版不能通过正式发布检查。

## 打包产物

每个平台只构建一次客户端。两份 VSIX 的扩展 ID 和版本相同，安装时二选一。

- 轻量版 `publish/vscode-lua-<version>-<target>.vsix` 保留原文件名，按需下载声明包。Visual Studio Marketplace 和正式版的 Open VSX 使用轻量版。
- 全量版 `publish/vscode-lua-<version>-<target>-full.vsix` 在轻量版的基础上附带 `server/addons/<name>.zip`，可离线使用随包提供的声明包。GitHub Releases 同时提供两个版本。

生成全量版需要访问 GitHub。打包脚本按包内 `server/script/addon/index.json` 选择最低版本要求不超过当前服务端版本的最高修订，检查直接依赖是否齐全，从 `LuaLS/LLS-Addons` 的指定发布批次下载归档并核对字节数和 SHA-256。校验失败会中止打包。

## 发布通道

- `4.0.x` 使用扩展标签 `v4.0.x-preview`。各平台的 VSIX 都带预发布标记。CI 将轻量版发布到 Visual Studio Marketplace 预发布通道，将轻量版和全量版发布到扩展仓库的 GitHub Pre-release。GitHub 的 Latest 和 Open VSX 保留正式版。从 4.0.9 起，服务端另用 `4.0.x-preview` 标签发布独立预览包。两仓的 GitHub Release 标题均使用各自的标签名。
- 从 `4.1.0` 开始使用正式标签 `v4.1.0`。正式版同时发布到 GitHub Release、Visual Studio Marketplace 和 Open VSX。
- 发布通道由 `server/VERSION` 决定。构建拒绝不匹配的标签。每个平台都会在解包后重新生成并比对设置、英中语言文件、Schema 和语义着色映射，核对两份日志与服务端源文件完全一致，检查扩展身份、目标平台、版本和预发布标记，再启动包内服务验证补全。

## 发布步骤

1. 先确认服务端的版本提交已推送，目标版本与 `server/VERSION` 一致。把扩展的 `server` 子模块指向该提交，运行打包，复核变更日志、生成文件和 VSIX。
2. 显式提交要发布的文件与子模块指针，推送待发布分支，检查分支构建。预览版和正式版均按平台独立发布，允许各平台暂时使用不同版本。命令不会自动暂存、提交或推送其他分支。
3. 运行 `npm run release` 预检。它核对版本、已跟踪改动和远端同名标签。本地手册子模块的工作区不参与打包，提交的手册指针必须与索引相同。预检不会创建标签。
4. 获得明确发布授权后执行下列命令。它会把当前提交直接推送为扩展仓库的单个远端标签，例如 `v4.0.0-preview`，触发公开发布。

```sh
npm run release -- --publish
```

推送一次标签即可。[构建矩阵](../.github/workflows/build.yml)为五个平台分别调用[单平台工作流](../.github/workflows/platform.yml)。每个平台验包通过后立即发布自己的 VSIX，无需等待其他平台。排队或失败只影响该平台。分支和拉取请求只构建测试，不发布。

## 补发失败的平台

在标签的 Actions 记录中重跑对应平台失败的任务。构建失败时会重新验包，发布失败时可单独重跑发布任务。各平台共用一个 GitHub Release。已上传的同名附件不会被替换，重试会下载该附件继续发布，市场已存在的版本和平台会跳过。核对两个渠道对应的 VSIX 后即可结束，无需重推标签。
