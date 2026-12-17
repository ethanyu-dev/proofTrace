# ProofTrace Design Tokens

[`geist.css`](./geist.css) 是控制台和 CloudShop 演示站共用的样式入口，定义了 **72 个 CSS 自定义属性**，同时提供全局基础样式和 `.g-*` 控件。浅色主题覆盖其中 65 个变量，两套主题共用字体和圆角。下表列出当前实现，选型建议供开发新界面时参考。

## 接入与切换主题

在工作区应用的 `dependencies` 中加入 `"@prooftrace/design-tokens": "workspace:*"`。这是私有工作区包，唯一导出路径为 `./geist.css`。在应用入口导入一次，业务样式放在最后。

```tsx
import '@prooftrace/design-tokens/geist.css';
import './styles.css';
```

- `:root` 和 `[data-theme="dark"]` 提供深色，`[data-theme="light"]` 提供浅色，同时设置浏览器原生控件的 `color-scheme`。应用可用 `document.documentElement.dataset.theme = 'light'` 切换。样式包不会自动读取系统偏好。
- [控制台](../../apps/web-console/src/ThemeSwitcher.tsx) 默认跟随设备。[首屏脚本](../../apps/web-console/index.html) 在样式加载前确定明暗，登录页和工作区共用这一设置。跟随模式下，`useTheme` 监听 `prefers-color-scheme` 的变化，`data-theme` 始终为 `light` 或 `dark`。浏览器缺少 `matchMedia` 时回退到深色。
- 点击显示器、太阳或月亮图标，分别将 `system`、`light` 或 `dark` 写入 `localStorage` 的 `prooftrace-theme`。设备自动切换时不会写入。旧版保存的浅色或深色会保留，包括旧版自动保存的默认深色。点击显示器即可恢复跟随设备。浏览器禁用本地存储时，选择仅在当前页面生效。
- [演示站](../../apps/demo-site/index.html) 在 `<html>` 上固定初始浅色。两个应用都在各自的 HTML 中加载 Geist 和 Geist Mono，包内只声明字体栈。
- 导入会影响整个页面，包括 `box-sizing`、正文、标题、表单、键盘焦点和 WebKit 滚动条。局部设置 `data-theme` 时，容器应同时指定背景与文字颜色，避免继承外层已经计算好的前景色。

## 开发示例

用现成控件组织一行漏斗步骤。业务样式处理排版、长事件名换行、说明文字和键盘焦点。点击操作由应用传入。

```tsx
function FunnelStep({ onEdit }: { onEdit: () => void }) {
  return (
    <div className="g-card funnel-step">
      <span className="g-badge g-badge-blue">自定义事件</span>
      <code className="geist-mono">submit_order</code>
      <span className="tabular-nums">到达 128 人</span>
      <button type="button" className="g-btn g-btn-sm" onClick={onEdit}>编辑步骤</button>
    </div>
  );
}
```

```css
.funnel-step {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 12px;
}
.funnel-step code { overflow-wrap: anywhere; }
.funnel-step .tabular-nums { color: var(--ds-gray-900); }
.funnel-step .g-btn:focus-visible { box-shadow: var(--ds-focus-ring); }
```

## 控件速查

| 需求 | 现有类与行为 |
| --- | --- |
| 按钮 | 基类 `.g-btn` 高 32px。叠加 `.g-btn-primary` 用于主操作，`.g-btn-ghost` 用于弱操作，`.g-btn-danger` 用于危险操作。`.g-btn-sm` 将高度改为 28px。禁用时使用原生 `disabled`。 |
| 输入与选择 | `.g-input`、`.g-select` 高 32px，字号 13px。提供独立的悬停和聚焦样式，字段说明应使用可见标签。 |
| 卡片 | `.g-card` 提供面板背景、8px 圆角和带描边的小阴影。内边距由页面决定。 |
| 状态 | `.g-badge g-badge-green` 高 20px，`.g-dot g-dot-green` 直径 6px。两种组件均提供 `gray`、`blue`、`green`、`amber`、`red`、`purple` 变体。状态点旁保留文字。 |
| 分段选择 | `.g-segmented` 内放原生 `button`，选中项加 `.active`。若用作一组切换按钮，由应用同步 `aria-pressed` 和组名。 |
| 数字与标识符 | `.tabular-nums` 启用等宽数字。`.geist-mono` 同时设置等宽字体和等宽数字，适合事件名、路径、ID 与时间戳。 |

## 颜色

### 表面、文本和主操作

| 变量 | 深色 | 浅色 | 选型建议 |
| --- | --- | --- | --- |
| `--ds-background-200` | `#000000` | `#fafafa` | 页面底色、代码区 |
| `--ds-background-100` | `#0a0a0a` | `#ffffff` | 面板、输入框、顶栏 |
| `--ds-gray-100` | `#1a1a1a` | `#f2f2f2` | 控件悬停 |
| `--ds-gray-200` | `#1f1f1f` | `#ebebeb` | 分段选择的选中项 |
| `--ds-gray-300` | `#292929` | `#e6e6e6` | 低对比填充 |
| `--ds-gray-400` | `#2e2e2e` | `#ebebeb` | 不透明分隔线 |
| `--ds-gray-500` | `#454545` | `#c9c9c9` | 装饰性分隔符 |
| `--ds-gray-600` | `#878787` | `#a8a8a8` | 中性状态点 |
| `--ds-gray-700` | `#8f8f8f` | `#8f8f8f` | 当前输入框占位符 |
| `--ds-gray-800` | `#7d7d7d` | `#7d7d7d` | 辅助图形 |
| `--ds-gray-900` | `#a1a1a1` | `#666666` | 字段说明、次级文本 |
| `--ds-gray-1000` | `#ededed` | `#171717` | 标题、正文、关键数字 |
| `--ds-contrast-bg` | `#ededed` | `#171717` | 主按钮背景 |
| `--ds-contrast-bg-hover` | `#cccccc` | `#383838` | 主按钮悬停 |
| `--ds-contrast-fg` | `#0a0a0a` | `#ffffff` | 主按钮文字与图标 |
| `--ds-brand-accent` | `#52a8ff` | `#0070f3` | [品牌标记](../../apps/web-console/src/BrandLogo.tsx)的强调点 |

灰阶编号与亮度并非严格递增。浅色面板上，`--ds-gray-700` 对 `--ds-background-100` 的对比度约为 3.23∶1，`--ds-gray-900` 约为 5.74∶1。需要用户读懂的操作提示优先选后者，避免只写在占位符里。

### 透明灰阶

深色主题叠加白色，浅色主题叠加黑色。数值为不透明度，最终颜色取决于底色。常用组合是行悬停用 `100`，表格分隔线用 `200`，输入框悬停描边用 `500`。

| 变量 | 深色 | 浅色 |
| --- | --- | --- |
| `--ds-gray-alpha-100` | 6% | 5% |
| `--ds-gray-alpha-200` | 9% | 8% |
| `--ds-gray-alpha-300` | 13% | 10% |
| `--ds-gray-alpha-400` | 14% | 8% |
| `--ds-gray-alpha-500` | 24% | 21% |
| `--ds-gray-alpha-600` | 51% | 34% |
| `--ds-gray-alpha-700` | 54% | 44% |
| `--ds-gray-alpha-900` | 61% | 61% |
| `--ds-gray-alpha-1000` | 92% | 91% |

### 事件与状态

沿用[回放时间轴](../../apps/web-console/src/ReplayViewer.tsx)的配色，蓝色表示自定义事件，紫色表示身份关联，琥珀色表示 API 异常，红色表示 JS 报错，灰色表示正常网络请求，绿色用于其他常规事件。跨视图展示同一事件时保留文字标签和颜色。[转化漏斗](../../apps/web-console/src/funnel.css)用蓝色实心区域展示累计转化率，用中性灰斜纹标出较上步流失的部分，异常影响人数单独列出。

彩色徽章用 `100` 铺底、`300` 描边、`900` 显示文字，状态点用 `700`。`200` 可用于悬停。各色提供的档位不同，青色没有配套的徽章或状态点类。

| 变量 | 深色 | 浅色 |
| --- | --- | --- |
| `--ds-blue-100` | `#0f1c2e` | `#f0f7ff` |
| `--ds-blue-200` | `#10233d` | `#ebf5ff` |
| `--ds-blue-300` | `#0f2f57` | `#cce6ff` |
| `--ds-blue-600` | `#0070f3` | `#0070f3` |
| `--ds-blue-700` | `#0072f5` | `#0070f3` |
| `--ds-blue-800` | `#0062d1` | `#0060d1` |
| `--ds-blue-900` | `#52a8ff` | `#0068d6` |
| `--ds-blue-1000` | `#eaf6ff` | `#00254d` |
| `--ds-green-100` | `#0b2212` | `#effbef` |
| `--ds-green-200` | `#0f2e18` | `#dcf6de` |
| `--ds-green-300` | `#123e1f` | `#b8e8bc` |
| `--ds-green-700` | `#45a557` | `#29a34a` |
| `--ds-green-900` | `#62c073` | `#1b7f37` |
| `--ds-amber-100` | `#291800` | `#fff8eb` |
| `--ds-amber-200` | `#331b00` | `#ffefcc` |
| `--ds-amber-300` | `#4d2900` | `#ffe099` |
| `--ds-amber-700` | `#ffb224` | `#f5a623` |
| `--ds-amber-900` | `#ff990a` | `#a35200` |
| `--ds-red-100` | `#2a1314` | `#fff0f0` |
| `--ds-red-200` | `#3c1618` | `#ffe5e5` |
| `--ds-red-300` | `#561a1e` | `#ffcccc` |
| `--ds-red-700` | `#e5484d` | `#e5484d` |
| `--ds-red-900` | `#ff6166` | `#cb2a2f` |
| `--ds-purple-100` | `#231529` | `#f9f1fe` |
| `--ds-purple-200` | `#2e1938` | `#f3e4fd` |
| `--ds-purple-300` | `#432155` | `#e4c6fa` |
| `--ds-purple-700` | `#8e4ec6` | `#8e4ec6` |
| `--ds-purple-900` | `#bf7af0` | `#793aaf` |
| `--ds-teal-100` | `#07221f` | `#eefbf9` |
| `--ds-teal-200` | `#0a2f2a` | `#d8f6f2` |
| `--ds-teal-700` | `#0ac7b4` | `#0d9488` |
| `--ds-teal-900` | `#0ac7b4` | `#067a6e` |

## 描边、阴影和焦点

除 `--ds-focus-color` 外，本组变量直接传给 `box-shadow`。描边通过阴影实现，不占布局空间。下表阴影参数按水平偏移、垂直偏移、模糊半径和黑色不透明度排列。

| 变量 | 实现与选型 |
| --- | --- |
| `--ds-shadow-border` | 1px 外描边，使用 `--ds-gray-alpha-400`，适合输入框和次按钮。 |
| `--ds-shadow-border-subtle` | 1px 外描边，使用 `--ds-gray-alpha-200`，适合分段选择的选中项。 |
| `--ds-shadow-small` | 深色 `0 1px 2px / 35%`，浅色 `0 1px 2px / 4%`。 |
| `--ds-shadow-medium` | 深色 `0 4px 16px / 45%`，浅色叠加 `0 2px 6px / 5%` 和 `0 8px 24px / 4%`。 |
| `--ds-shadow-border-small` | 常规描边叠加小阴影，用于卡片。 |
| `--ds-shadow-border-medium` | 常规描边叠加中阴影，用于回放播放器等突出表面。 |
| `--ds-focus-color` | 深色取 `--ds-blue-900`，浅色取 `--ds-blue-700`。 |
| `--ds-focus-ring` | 内圈用 `--ds-background-100` 扩展到 2px，外圈用 `--ds-focus-color` 扩展到 4px。 |

基础样式为按钮、链接、输入框和选择框提供 `:focus-visible` 双环。`.g-input` 和 `.g-select` 的 `:focus` 会改用灰色双环，按钮悬停或分段选中样式也可能覆盖焦点阴影。新增交互时用 Tab 检查各状态，尤其留意父容器裁剪和 `box-shadow` 覆盖。

## 字体与圆角

| 变量 | 两个主题共用 | 选型 |
| --- | --- | --- |
| `--font-sans` | `"Geist", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", sans-serif` | 导航、说明、表单 |
| `--font-mono` | `"Geist Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace` | 代码、ID、时间戳 |
| `--ds-radius-xs` | `4px` | 代码块、小标签 |
| `--ds-radius-sm` | `6px` | 按钮、输入框 |
| `--ds-radius-md` | `8px` | 卡片、播放器 |
| `--ds-radius-lg` | `12px` | 大面板 |
| `--ds-radius-full` | `9999px` | 胶囊徽章 |

正文默认 14px、行高 1.5，标题字重 600、字距 −0.025em。当前包没有为字号、行高、间距、断点、层级或动效时长定义变量，示例中的 `8px` 和 `12px` 是局部布局值。

## 维护建议

1. 先检查现有控件和变量。新增跨应用复用的颜色时，在 `geist.css` 同时定义深浅色，并更新本表。新增主题无关变量时放入共享的根规则。
2. 修改前后分别查看[控制台](../../apps/web-console/src/main.tsx)和[演示站](../../apps/demo-site/src/main.tsx)，检查两个主题中的文字、长 ID、悬停、禁用、键盘焦点与选中状态。
3. 本包的 `build`、`typecheck` 脚本只输出提示。可在仓库根目录运行 `pnpm --filter @prooftrace/web-console --filter @prooftrace/demo-site run build` 检查消费端打包，另外核对变量名和浏览器实际渲染。
