# OpenList Worker 新版前台

基于 [Worker 20542cad](https://github.com/ihuayu8/OpenList-Worker/tree/20542cad22a7cdc7b6a3aaf9b8683ef74995c03e) 和 [OpenList-Frontend 4.2.10](https://github.com/OpenListTeam/OpenList-Frontend/tree/2ee108fda6fb1bbaafb0a85e23ee28ae016d2970)。前台的「我的分享」和个人 S3 设置依赖本仓库新增的服务端接口，升级时请同时部署前后端。

## 接入已有项目

如果使用完整源码包，解压后直接进入项目根目录。若用补丁，请在相同基准版本的干净工作区中执行以下命令。把补丁路径换成实际文件位置。

```sh
git apply --check OpenList-modern.patch
git apply OpenList-modern.patch
```

建议使用 Node.js 24 和 pnpm 9.15.4。构建机需有 Git、npx、curl、tar，能访问 GitHub 和 npm。前端安装使用上游指定的 pnpm 11.28.11。

```sh
pnpm install --frozen-lockfile
pnpm run build
```

构建后可用 `pnpm run dev:worker` 本地检查。沿用原项目的数据库、绑定和运行变量配置。部署时选择包含本次更改的仓库分支，部署命令与原项目一致。直接点击主 README 的上游部署按钮会拉取官方原版。

## 直接使用预编译前端

将配套的 `OpenList-dist.zip` 解压至 Worker 根目录，确认入口为 `dist/index.html`。预编译资源和 Worker 源码应来自同一版本。在已安装 Worker 依赖的项目中，执行 `pnpm run build:edge` 生成服务端产物，或执行 `pnpm run dev:worker` 本地检查。若已连接部署平台，请确保它能拿到同一份静态资源。

- 只替换 `dist` 时，原版 Worker 的 `pnpm run build` 会重新获取前端。需要复用完整构建命令时，把静态文件放到另一个目录，并将构建变量 `FRONTEND_DIST` 指向其中包含 `index.html` 的目录。不要把该变量指向构建目标 `dist` 本身。
- 使用同源静态资源时留空 `ASSET_URLS`。使用自有 CDN 时，上传本次构建的整套静态资源，并将该变量指向对应目录。指向官方 npm 包的 CDN 可能回退到官方界面。
- 升级后如仍看到旧版，请检查构建日志中的 `Building modern frontend`、实际部署分支与 HTML 缓存。

## 使用变化

- 登录和初始化保留站点自定义标志，未自定义时使用内置图标。文件页使用自适应宽度，原有的容器设置会区分受限与全宽布局。
- 首页显示当前加载的可见文件夹与文件数量。子目录提供面包屑和返回上级。快捷访问优先显示收藏目录，然后补充根目录与最近目录，最多五项。标题右侧可切换到目录树。
- 收藏按站点路径和账号保存在当前浏览器。最近访问仅在当前标签页的会话中保留最近 40 项，可手动清空。两者只记录路径和文件夹标记，不记录分享链接、密码或签名。移动、改名后可能需要重新收藏。
- 文件列表默认显示复选框，已有设置优先。勾选后显示批量工具栏。每行的省略号与右键共用原操作菜单。新建菜单提供文件和文件夹。手机端的离线下载与目录维护操作在工具栏的更多菜单中。
- 搜索优先调用现有索引。停用索引、分享目录或索引未命中时，界面标明只在当前已加载的可见条目中搜索。原有语言包继续生效，新增文案提供简中、繁中、英文，其余语言使用英文回退。
- 媒体库启用时，侧栏按已启用的媒体类型提供入口。管理后台与媒体库内部沿用官方页面。

## 我的分享与 S3

- 登录后从侧栏进入「我的分享」。有分享权限的用户可以搜索、复制、编辑、启用、停用和删除自己的链接，也可以从文件列表选择文件后直接分享。管理员可在原管理后台查看全站分享。
- 「S3 对象存储」对管理员显示全站网关、区域、重定向、全站密钥和桶映射。全站密钥拥有管理员权限，不能分发给普通用户。关闭全站网关也会停止个人密钥访问。
- 普通用户在同一入口设置自己的桶名和目录，点击「生成并启用」，将页面上的 Endpoint、区域、Access Key ID 和 Secret Access Key 填入支持路径式访问的 S3 客户端。个人 Secret Key 只在生成或轮换时返回，离开前请复制保存。轮换会使旧密钥失效，撤销会删除该账号的密钥和桶映射，不会删除文件。
- 每个普通账号可设置一对密钥和多个桶。目录以用户根目录为起点，受账号读写权限和全站桶映射限制。全站配置了桶映射时，个人目录必须位于相应的可访问范围内。个人配置随账号删除而清除。
- 个人密钥与全站密钥沿用 Worker 的敏感配置存储机制。默认的 `DB_CIPHER=none` 会以明文保存，请保护数据库和备份。需要加密存储时请按项目说明配置 `DB_CIPHER` 与持久化密钥。

## 维护和回退

`scripts/fetch-frontend.mjs` 在临时目录中检出锁定的官方前端提交，覆盖 `frontend/src` 的同名组件，复用原有翻译下载、Vite 编译、manifest 和 S3 菜单处理。该目录只包含改动文件。上游 MIT 许可证保留在 `frontend/LICENSE`。更新前端提交时应对照上游逐个合并这些文件。

- 页面框架和快捷访问位于 `src/pages/home/Layout.tsx` 和 `library.ts`。图标和插画为内置 SVG。色彩与响应式布局位于 `palette.css`、`workspace.css` 及 `../login/auth.css`。
- 构建变量 `FRONTEND_THEME=classic` 恢复原有前端获取逻辑。显式传入 `FRONTEND_DIST`、`FRONTEND_REPO`、`FRONTEND_VERSION`、`FRONTEND_PKG`、`FRONTEND_REGISTRY`、`FRONTEND_GIT_URL`、`FRONTEND_GIT_REF` 或 `FRONTEND_BUILD_FROM_SOURCE=1` 时优先遵循原有来源配置。
- `pnpm run build` 会覆盖两个云函数入口占位文件。按照原项目约定，提交代码时保留仓库里的占位文件，排除构建产物、部署凭据和测试数据。
