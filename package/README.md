# 发布 VS Code 扩展

从扩展仓库根目录运行命令。服务端是 `server` 子模块，版本来源为 `server/VERSION`。`npm run sync` 只更新扩展文件，不会更新子模块或修改服务端版本。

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

需要 Node.js 24、npm、Git、tar 和 PATH 中的 `vsce`（由 `@vscode/vsce` 提供）。本机已有宿主时从同步步骤开始。

- `npm run sync` 调用宿主的 `--build-config` 更新 VS Code 设置、英中译文、两份目录 Schema 和清单版本。保留扩展命令及语义着色映射。检查并提交生成文件。
- `npm run package` 检查生成内容，在独立临时目录按两个锁文件安装依赖并构建客户端、Addon 管理界面。Lua 手册取自扩展 Git 索引锁定的文档子模块提交。输出在 `publish/`，不提交、不打标签、不发布。交叉编译时显式传入目标，例如 `npm run package -- --target darwin-x64`，宿主须已为该目标构建。
- [市场版本规则](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#prerelease-extensions)仅接受三段数字。开发版 `4.0.0-dev` 的本地 VSIX 文件名保留完整版本，扩展元数据为 `4.0.0`，包内服务仍显示 `4.0.0-dev`。开发版不能通过正式发布检查。

## 正式发布

1. 先确认服务端的正式版本提交已推送，目标版本与 `server/VERSION` 一致。把扩展的 `server` 子模块指向该提交，运行同步和打包，复核变更日志、生成文件和 VSIX。
2. 显式提交要发布的文件与子模块指针，推送待发布分支，确认五个平台的 CI 都通过。命令不会自动暂存、提交或推送其他分支。
3. 运行 `npm run release` 预检。它核对版本、生成文件、已跟踪改动和远端同名标签。预检不会创建标签。
4. 获得明确发布授权后执行下列命令。它会把当前提交直接推送为扩展仓库的单个远端标签，例如 `v4.0.0`，触发公开发布。

```sh
npm run release -- --publish
```

[工作流](../.github/workflows/build.yml)在五个平台构建，解压 VSIX 后测试包内服务。全部通过才上传 GitHub Release，再使用仓库密钥 `VSCE_TOKEN` 和 `OVSX_TOKEN` 发布到 Visual Studio Marketplace 和 Open VSX。分支构建仅保留 CI 产物。若部分市场发布失败，先核对已发布的版本和平台，避免重复推送同一个标签。
