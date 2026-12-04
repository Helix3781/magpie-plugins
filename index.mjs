// magpie-plugins：自用的 Magpie 插件集合。
//
// 为什么要这样：magpie 安装 GitHub 插件走的是 `bun add`，而 bun 不支持
// git 依赖的子目录（`github:owner/repo#path` 一律 404）。所以仓库根本身
// 就是一个可加载的插件，各个子插件住在 plugins/<名字>/ 里，由这个入口
// 转发出去——magpie 加载根包时，这些插件就一起被加载了。
//
// 现在只有一个：随机签到。
//
//   magpie plugin add github:Helix3781/magpie-plugins
//
// 想单独装某一个子插件，见 README（用本地路径装）。
import randomCheckin from "./plugins/random-checkin/index.mjs"

export { randomCheckin }

// default export 刻意不带 id / server：magpie 的插件宿主看到 default
// export 里有 id 或 server 就只认它一个，看到没有才会去遍历模块的其它
// 导出，把每个带 server 的都当成一个插件（见 internal/plugin/host.js 的
// servers()）。
export default {
  plugins: [
    {
      id: randomCheckin.id,
      name: "随机签到",
      dir: "plugins/random-checkin",
    },
  ],
}
