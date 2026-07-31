# 统一修复博客 Markdown 渲染 + 代码高亮 + Mermaid 支持

## 问题

1. 36处 `showdown.Converter` 中有31处没有启用 `tables: true`，导致表格渲染为纯文本
2. 代码块没有语法高亮（showdown 只生成 `<pre><code>` 标签，不做高亮）
3. 不支持 Mermaid 图表（流程图、思维导图等）

## 方案

### 核心思路：创建统一渲染函数 + 引入 highlight.js & mermaid

**不逐一修改 36 处 Converter 调用**，而是：

1. 在 `learnOpenGLES.js` 顶部创建一个统一的 `renderMarkdown(mdText)` 函数，内部：
   - 启用 showdown 全部常用扩展（tables, strikethrough, tasklists 等）
   - 返回渲染后的 HTML

2. 将所有 36 处 `new showdown.Converter(...).makeHtml(...)` 替换为 `renderMarkdown(...)` 调用

3. 引入 highlight.js（CDN），在 markdown 渲染完插入 DOM 后，对 `<pre><code>` 执行 `hljs.highlightAll()`  
   - 或者用 showdown 内置的钩子在生成 HTML 时给 `<code>` 加上语言 class

4. 引入 mermaid.js（CDN），在 markdown 渲染完后调用 `mermaid.run()` 渲染 `<pre><code class="language-mermaid">` 块

### 具体修改

#### 1. index.html — 引入 highlight.js 和 mermaid（CDN）

```html
<!-- 代码高亮 -->
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/styles/github.min.css">
<script src="https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/highlight.min.js"></script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/languages/glsl.min.js"></script>

<!-- Mermaid 图表 -->
<script src="https://cdnjs.cloudflare.com/ajax/libs/mermaid/10.9.0/mermaid.min.js"></script>
```

#### 2. learnOpenGLES.js — 添加统一渲染函数

在文件顶部（变量声明区之后）添加：

```javascript
// ── 统一 Markdown 渲染：表格 + 代码高亮 + Mermaid ──
function renderMarkdown(mdText) {
    var convertor = new showdown.Converter({
        tables: true,
        strikethrough: true,
        tasklists: true,
        ghCodeBlocks: true,
    });
    return convertor.makeHtml(mdText);
}

// 渲染完成后对容器内的代码块做语法高亮 + mermaid 初始化
function postProcessBlog(container) {
    // 代码高亮
    if (window.hljs) {
        container.querySelectorAll('pre code').forEach(function (block) {
            // mermaid 块不做代码高亮
            if (!block.classList.contains('language-mermaid') && !block.classList.contains('mermaid')) {
                hljs.highlightElement(block);
            }
        });
    }
    // Mermaid 图表渲染
    if (window.mermaid) {
        container.querySelectorAll('pre code.language-mermaid').forEach(function (block) {
            var pre = block.parentElement;
            var div = document.createElement('div');
            div.className = 'mermaid';
            div.textContent = block.textContent;
            pre.parentElement.replaceChild(div, pre);
        });
        mermaid.run();
    }
}
```

#### 3. learnOpenGLES.js — 批量替换所有 Converter 用法

将所有 `new showdown.Converter(...).makeHtml(text)` 和 `convertor.makeHtml(text)` 模式统一为：

```javascript
// 之前：
let convertor = new showdown.Converter();
let htmlContent = convertor.makeHtml(markdownReader.responseText);
mUIXxx.innerHTML = htmlContent;

// 之后：
mUIXxx.innerHTML = renderMarkdown(markdownReader.responseText);
postProcessBlog(mUIXxx);
```

#### 4. index.html — 添加基础 table 样式

博客表格默认没有边框，添加简单 CSS：

```css
/* Blog 表格样式 */
#vertical table {
    border-collapse: collapse;
    margin: 12px 0;
}
#vertical table th, #vertical table td {
    border: 1px solid var(--border-subtle);
    padding: 6px 12px;
}
#vertical table th {
    background: var(--accent-soft);
}
```

### 不采用的替代方案

- **下载 highlight.js/mermaid 到 public/**：虽然项目现有库都是本地 bundle，但这两个库体积较大（highlight.js ~1MB+, mermaid ~3MB），用 CDN 更合理，且 GitHub Pages 本身就依赖网络
- **用 prism.js 替代 highlight.js**：都可以，但 highlight.js 生态更大、GLSL 支持更好
