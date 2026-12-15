---
aliases:
  - 渲染对照样例
tags:
  - render-check
  - 快速提问/渲染
date: 2026-12-15
reference: "[[Quick Ask UI Test/alpha]]"
---

# 一、文字与排版

## RC-01 文档属性

这是正文的第一段。上方是文档属性，正文从这里开始。

这一段用于检查属性之后是否出现多余的代码框、按钮或空白。

## RC-02 标题层级

# 一级标题

正文跟在一级标题之后。

## 二级标题

### 三级标题与 **粗体**

#### 四级标题与 `行内代码`

##### 五级标题与 ==高亮==

###### 六级标题与 [[test-note]]

下划线式一级标题
================

下划线式二级标题
----------------

标题之后的正文应该清晰可读。

## RC-03 段落与换行

第一段的第一行
第一段的第二行

第二段的第一行  
第二段的第二行，上一行末尾有两个空格。

第三段的第一行\
第三段的第二行，上一行末尾有反斜杠。

第四段的第一行<br>第四段的第二行。

普通空格：甲    乙    丙。

不换行空格：甲&nbsp;&nbsp;&nbsp;乙。

连续空行之前。


连续空行之后。

## RC-04 行内格式

普通文字，**星号粗体**，__下划线粗体__，*星号斜体*，_下划线斜体_。

***同时加粗和倾斜***，**粗体中的 _斜体_**，*斜体中的 **粗体***。

~~已经删除的结论~~，==需要注意的内容==，==**特别重要的结论**==。

行内代码 `const answer = 42;` 与普通文字在同一行。

**粗体中的 `inline code`**，~~删除的 `旧参数`~~。

中英文混排：模型使用 **Attention** 机制处理 `token`，最终得到 ==输出序列==。

## RC-05 转义与字面量

\*这里不是斜体\*，\*\*这里不是粗体\*\*。

\# 这里不是标题。

\> 这里不是引用。

\- 这里不是列表。

\[普通方括号\]，\[\[test-note\]\]，\#普通标签。

转义美元符号 \$100 与真实公式 $x+1$。

实体字符：&amp; &lt; &gt; &quot; &#169; &#x4E2D;。

代码中的反引号：``a ` b``。

代码中的 Markdown：`**粗体** [[test-note]] ==高亮== $x$`。

## RC-06 注释

左侧可见%%这句话应该隐藏%%右侧可见。

注释之前。

%%
这里是一段多行注释。
**粗体内容**、[[test-note]] 和 $x+y$ 都应该隐藏。
第二行注释。
%%

注释之后。

HTML 注释之前。<!-- 这一段也应该隐藏 -->HTML 注释之后。

字面量：`%%这段必须可见%%`。

## RC-07 分隔线

第一段。

---

第二段。

***

第三段。

___

第四段。

## RC-08 多语言与特殊字符

中文标点：「引号」、《书名》、（括号）、省略号……以及破折号——结束。

日本語の文章と漢字、ひらがな、カタカナ。

한국어 문장과 English words 12345.

العربية لغة جميلة، والعدد 123.

עברית לצד English 123.

方向混排：<span dir="rtl">مرحبا بالعالم 123</span>，然后继续中文。

表情符号：😀 🧠 🔬 📚 ✅ ⚠️ ❌ 👩‍💻 👨‍👩‍👧‍👦 🏳️‍🌈。

组合字符：é、é、Å、Å、α、β、γ、→、↔、∞、≠。

全角字符：ＡＢＣ１２３；半角字符：ABC123。

## RC-09 超长内容

超长单词：

RenderCheckABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789End

连续中文：

这是一段用于检查窄侧栏自动换行的连续中文文字这里没有刻意插入任何空格也没有手动插入换行希望能够观察文字是否始终留在当前气泡内部而且不会把整个会话区域撑宽同时还需要检查最后几个字符是否完整显示到这里结束。

超长网址：

https://example.org/research/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa?language=zh-CN&mode=render-check#conclusion

超长行内代码：

`renderCheckVeryLongIdentifierWithoutAnySpacesABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789End`

长内容之后，正文应恢复正常宽度。

# 二、列表、引用与 HTML

## RC-10 无序列表与混合列表

- 一级项目甲
  - 二级项目甲
    - 三级项目甲
    - 三级项目乙
  - 二级项目乙
    1. 有序子项一
    2. 有序子项二
- 一级项目乙
- 一级项目丙，包含 **粗体**、`代码` 和 [[test-note]]

另一组项目：

* 星号项目甲
* 星号项目乙

另一组项目：

+ 加号项目甲
+ 加号项目乙

宽松列表：

- 第一项的第一段。

  第一项的第二段，这一段仍然属于第一项。

  - 子项一
  - 子项二

- 第二项只有一段。

列表结束。

## RC-11 有序列表与起始编号

从七开始：

7. 第七项
8. 第八项
9. 第九项
10. 第十项
11. 第十一项

源文本重复编号：

1. 第一项
1. 第二项
1. 第三项

圆括号编号：

3) 第三项
4) 第四项

包含段落的有序列表：

1. 第一步是整理材料。

   这段补充说明属于第一步。

   > 这里是第一步引用的材料。

2. 第二步是得出结论。
   - 子步骤甲
   - 子步骤乙

3. 第三步结束。

## RC-12 任务列表

- [ ] 尚未开始
- [x] 已经完成
- [X] 大写标记完成
- [/] 正在进行
- [-] 已经取消
- [?] 等待确认
- [!] 需要注意
- [ ] 包含子任务
  - [x] 已完成的子任务
  - [ ] 尚未完成的子任务
  - [/] 进行中的子任务
- [x] 已完成并包含 **粗体**、`代码`、[[test-note]]

任务列表之后的普通段落。

## RC-13 引用与嵌套引用

> 第一层引用的第一段，包含 `inline code` 与 [[RC-缺失笔记]]。
>
> 第一层引用的第二段。
>
> > 第二层引用，包含 **重点内容**。
> >
> > > 第三层引用，包含 ==高亮==。
> >
> > 回到第二层。
>
> 回到第一层。
>
> - 引用中的项目甲
> - 引用中的项目乙

引用结束，回到普通正文。

## RC-14 标注类型与别名

> [!note]
> 使用默认标题的普通标注。

> [!abstract] 摘要
> 这段内容概括研究的主要结果。

> [!info] 信息
> 补充相关信息。

> [!todo] 待办
> 复核数据来源。

> [!tip] 建议
> 提示内容包含 `参数` 和 [[test-note]]。

> [!important] 重要
> 这里有重要说明。

> [!success] 成功
> 操作已经完成。

> [!question] 问题
> 为什么会产生这种现象？

> [!warning] 警告
> 请注意潜在误差。

> [!failure] 失败
> 这次实验没有得到预期结果。

> [!danger] 危险
> 这里用于检查颜色和图标。

> [!bug] 缺陷
> 记录一个异常现象。

> [!example] 示例
> 这是一个简单的示例。

> [!quote] 引文
> 阅读是思考的起点。

> [!summary] 摘要别名

> [!tldr] 简短摘要

> [!hint] 提示别名

> [!check] 检查别名

> [!done] 完成别名

> [!help] 帮助别名

> [!faq] 常见问题

> [!caution] 注意别名

> [!attention] 关注别名

> [!fail] 失败别名

> [!missing] 缺失别名

> [!error] 错误别名

> [!cite] 引用别名

> [!research-check|sample] 自定义类型
> 观察未知类型的默认样式。

## RC-15 折叠与嵌套标注

> [!note]+ 默认展开的外层标注
> 外层正文包含 **粗体** 和 $a+b=c$。
>
> > [!warning]- 默认折叠的内层标注
> > 展开后可以看到 [[Quick Ask UI Test/alpha]]。
> >
> > - 内层项目一
> > - 内层项目二
>
> 外层标注结束。

> [!tip]- 点击展开查看结果
> 这是一段初始隐藏的内容。
>
> $$
> \frac{1}{2}+\frac{1}{3}=\frac{5}{6}
> $$
>
> 最后一行应该完整显示。

> [!success]+ **带格式的标题** 与 `code`
> 标注正文可以独立折叠。

## RC-16 行内 HTML

按下 <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>P</kbd> 打开命令面板。

水的化学式是 H<sub>2</sub>O，平方写作 x<sup>2</sup>。

<u>下划线</u>、<mark>HTML 高亮</mark>、<small>较小文字</small>。

<del>旧结论</del>，<ins>新结论</ins>。

<abbr title="人工智能">AI</abbr> 与 <strong>HTML 粗体</strong>。

<span style="color: var(--text-accent)">使用主题强调色的文字</span>。

第一行<br>第二行<br>第三行。

## RC-17 块级 HTML

<details>
<summary>点击查看补充说明</summary>
<p>这一段在展开后可见，包含 <strong>粗体</strong> 和 <code>代码</code>。</p>
</details>

<details open>
<summary>默认展开的详情</summary>
<p>这一段开始时应该可见。</p>
</details>

<div>
这里是 HTML 块中的 **Markdown 星号** 和 `反引号`。
</div>

<dl>
<dt>输入</dt>
<dd>需要处理的文本。</dd>
<dt>输出</dt>
<dd>模型生成的回答。</dd>
</dl>

<blockquote>
<p>这是使用 HTML 写成的引用。</p>
</blockquote>

块级 HTML 之后的普通段落。

# 三、标签、脚注与链接

## RC-18 标签

普通标签 #rendercheck 与中文标签 #快速提问。

嵌套标签 #快速提问/样式/表格 和 #research/reading。

其他形式 #render-check #render_check #2026实验 #A1。

纯数字 #12345 与真正的标签 #12345a。

转义标签 \#rendercheck，代码标签 `#rendercheck`。

普通文字中的井号 C# 和链接片段 [[Quick Ask UI Test/alpha#Alpha]]。

## RC-19 脚注

第一条参考资料来自编号脚注。[^1]

第二条参考资料使用命名脚注。[^研究]

再次引用同一条资料。[^研究]

这里有一条行内脚注。^[这是一条行内脚注，包含 **粗体** 与 `code`。]

这里引用一条较长的脚注。[^多段]

这里是一个没有定义的脚注引用。[^未定义]

[^1]: 第一条脚注的正文。

[^研究]: 第二条脚注包含 [[test-note]]、$x^2$ 和 [外部链接](https://example.org)。

[^多段]: 长脚注的第一行。
    这是同一条脚注的下一行。

    这是长脚注的第二段。

## RC-20 Wiki 内部链接

短文件名：[[alpha]]、[[beta]]、[[test-note]]。

带目录：[[Quick Ask UI Test/alpha]]、[[Quick Ask UI Test/beta]]。

带扩展名：[[Quick Ask UI Test/alpha.md]]、[[test-note.md]]。

显示别名：[[Quick Ask UI Test/alpha|第一篇笔记]] 与 [[Quick Ask UI Test/beta.md|第二篇笔记]]。

同一句话中的多个链接：先读 [[test-note]]，再读 [[papers/paper]]，最后返回 [[Quick Ask UI Test/alpha]]。

带格式的链接：**[[test-note|重点笔记]]** 和 ==[[papers/paper|论文]]==。

## RC-21 Markdown 内部链接

[编码空格路径](Quick%20Ask%20UI%20Test/alpha.md)

[省略扩展名](Quick%20Ask%20UI%20Test/beta)

[尖括号中的空格路径](<Quick Ask UI Test/alpha.md>)

[相对路径](./Quick%20Ask%20UI%20Test/beta.md)

[根目录路径](/papers/paper.md)

[带标题的链接](test-note.md "测试笔记")

[带有 **粗体** 的标签](papers/paper.md)

## RC-22 指向其他笔记的标题

[[Quick Ask UI Test/alpha#Alpha]]

[[Quick Ask UI Test/beta#Beta|跳转到乙笔记标题]]

[[Quick Ask UI Test/alpha.md#Alpha|带扩展名的标题链接]]

[Markdown 标题链接](Quick%20Ask%20UI%20Test/alpha.md#Alpha)

[另一篇笔记的标题](Quick%20Ask%20UI%20Test/beta.md#Beta)

以下文件存在，但目标标题故意不存在：

[[Quick Ask UI Test/alpha#不存在的标题|不存在的标题]]

## RC-23 当前笔记的标题与块

### 定位标题

这是可以被块引用的独立段落，内容是蓝色、绿色和橙色。 ^rc-target

#### 定位子标题

这是子标题下的一段内容。

- 块列表项目甲
- 块列表项目乙

^rc-list

### 定位链接

[[#定位标题]]

[[#定位标题#定位子标题|嵌套标题]]

[[#^rc-target|跳转到段落块]]

[[#^rc-list|跳转到列表块]]

[当前标题](#定位标题)

[编码后的当前标题](#%E5%AE%9A%E4%BD%8D%E6%A0%87%E9%A2%98)

[当前段落块](#^rc-target)

[编码后的当前块](#%5Erc-target)

## RC-24 不存在的文件

存在的对照：[[Quick Ask UI Test/alpha|存在的笔记]]。

不存在：[[RC-缺失笔记]]。

不存在且带别名：[[RC-缺失笔记|这篇笔记不存在]]。

不存在的目录：[[RC-缺失目录/缺失文档.md]]。

不存在且指向标题：[[RC-缺失笔记#不存在的章节]]。

不存在且指向块：[[RC-缺失笔记#^missing-block]]。

[不存在的 Markdown 文件](RC-Missing%20Note.md)

[不存在的带标题链接](RC-Missing%20Note.md#Section "缺失文件")

**[[RC-缺失笔记|加粗的缺失链接]]** 与普通文字。

> 引用中的 [[RC-缺失笔记]] 与 [[test-note]]。

## RC-25 外部链接

普通外部链接：[Obsidian](https://obsidian.md)。

带标题的外部链接：[示例网站](https://example.org "外部链接标题")。

含括号的目标：[带括号的路径](https://example.org/research/a_(b))。

带参数与片段：[查询结果](https://example.org/search?q=markdown&lang=zh#result)。

自动链接：<https://example.org/automatic>。

裸链接：

https://example.org/plain

www.example.org

邮箱：<reader@example.org> 与 reader@example.org。

邮件链接：[发送邮件](mailto:reader@example.org)。

Obsidian URI：[打开测试笔记](obsidian://open?file=test-note.md)。

## RC-26 引用式链接

完整引用：[参考网站][rc-site]。

折叠引用：[rc-site][]。

快捷引用：[rc-site]。

引用带格式的标签：[**参考资料**][rc-site]。

本地路径引用：[本地参考][rc-local]。

[rc-site]: https://example.org/reference "参考资料标题"
[rc-local]: Quick%20Ask%20UI%20Test/alpha.md

## RC-27 普通文件链接与 PDF 定位

普通笔记：[[papers/paper.md|论文正文]]。

PDF 文件：[[papers/attention.pdf]]。

PDF 页码：[[papers/attention.pdf#page=1|第一页]]。

[Markdown PDF 链接](papers/attention.pdf#page=1)

[指向 PDF 选区的链接](/papers/attention.pdf#page=1&selection=0,0,0,37)

图片文件普通链接：[[__qa045-ui-demo/red.png|打开红色图片]]。

[Markdown 图片文件链接](__qa045-ui-demo/red.png)

# 四、嵌入与媒体

## RC-28 整篇笔记嵌入

第一篇笔记：

![[Quick Ask UI Test/alpha]]

第二篇笔记：

![[Quick Ask UI Test/beta.md]]

Markdown 写法：

![嵌入论文正文](papers/paper.md)

含有 PDF 链接的笔记：

![[test-note]]

嵌入结束，下面是正常正文。

## RC-29 标题、块与缺失嵌入

嵌入现有标题：

![[Quick Ask UI Test/alpha#Alpha]]

使用 Markdown 嵌入标题：

![乙笔记标题](Quick%20Ask%20UI%20Test/beta.md#Beta)

嵌入当前笔记中的段落块：

![[#^rc-target]]

嵌入当前笔记中的列表块：

![[#^rc-list]]

嵌入当前笔记中的子标题：

![[#定位子标题]]

目标文件存在，但标题不存在：

![[Quick Ask UI Test/beta#不存在的章节]]

目标笔记不存在：

![[RC-缺失嵌入笔记]]

以下内容仍然应该正常显示。

## RC-30 图片语法与尺寸

原始大小：

![[__qa045-ui-demo/red.png]]

指定宽度：

![[__qa045-ui-demo/red.png|32]]

指定宽高：

![[__qa045-ui-demo/red.png|120x60]]

带说明和宽度：

![[__qa045-ui-demo/red.png|红色方块|48]]

Markdown 图片：

![红色方块](__qa045-ui-demo/red.png)

Markdown 图片指定宽度：

![红色方块|40](__qa045-ui-demo/red.png)

Markdown 图片指定宽高：

![红色方块|96x48](__qa045-ui-demo/red.png)

指定超过侧栏的宽度：

![[__qa045-ui-demo/red.png|900]]

图片之后的正文应恢复正常宽度。

## RC-31 不同容器中的图片

行内图片之前 ![[__qa045-ui-demo/red.png|24]] 行内图片之后。

> 引用中的图片：
>
> ![[__qa045-ui-demo/red.png|56]]

- 第一项包含图片。

  ![[__qa045-ui-demo/red.png|48]]

- 第二项是普通文字。

> [!example] 图片标注
> ![[__qa045-ui-demo/red.png|72]]
>
> 图片之后的说明。

## RC-32 带链接的图片

内部链接中的 Markdown 图片：

[![红色内部链接|64](__qa045-ui-demo/red.png)](test-note.md)

内部链接中的 Wiki 图片：

[![[__qa045-ui-demo/red.png|48]]](Quick%20Ask%20UI%20Test/alpha.md)

外部链接中的图片：

[![红色外部链接|64](__qa045-ui-demo/red.png)](https://example.org/)

相邻的文字链接：[打开笔记](test-note.md) 与 [打开网站](https://example.org/)。

## RC-33 图片资源与失败状态

内嵌数据图片：

![内嵌像素|32](data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==)

故意损坏的图片：

![图片无法加载](data:image/png;base64,AAAA)

普通图片对照：

![[__qa045-ui-demo/red.png|32]]

网络图片的独立测试语法，联网检查时单独使用：

```md
![网络图片|80](https://obsidian.md/favicon.ico)
```

## RC-34 PDF 嵌入

完整 PDF：

![[papers/attention.pdf]]

指定第一页：

![[papers/attention.pdf#page=1]]

指定高度：

![[papers/attention.pdf#height=220]]

同时指定页码与高度：

![[papers/attention.pdf#page=1&height=260]]

PDF 嵌入之后的正文。

# 五、代码与表格

## RC-35 基本代码块

无语言标记：

```
第一行普通文字
第二行包含 **Markdown** 与 [[test-note]]
第三行包含 $x^2$
```

纯文本：

```text
输入：你好
输出：世界
```

JavaScript：

```js
const answer = 42;
const message = "你好，世界";
console.log({ answer, message });
```

Python：

```python
def square(value: float) -> float:
    """计算一个数的平方。"""
    return value ** 2

print(square(3))
```

未知语言：

```render-check-unknown
模型输出 = 输入 + 处理
return 模型输出
```

## RC-36 其他代码围栏

波浪线围栏：

~~~json
{
  "name": "渲染检查",
  "enabled": true,
  "values": [1, 2, 3]
}
~~~

包含反引号围栏的 Markdown：

````md
下面是一个代码块：

```js
const nested = true;
```
````

四空格缩进代码：

    第一行缩进代码
    第二行缩进代码
        更深一级的缩进
    最后一行

空代码块：

```
```

最后保留一个空行的代码块：

```text
第一行
第二行

```

## RC-37 长代码与特殊字符

```js
const veryLongString = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-END";
const markdown = "**粗体** [[test-note]] $E=mc^2$ ==高亮==";
const html = "<div class=\"example\">内容 & 符号</div>";

function nested(value) {
    if (value !== null) {
        return `结果：${value}，包含中文与 emoji 🧠`;
    }
    return "空";
}
```

```text
起点    四个空格        八个空格
甲	乙	丙
| 这是代码中的表格 | 不应出现表格工具栏 |
| --- | --- |
| a | b |
终点
```

长代码结束。

## RC-38 嵌套代码块

1. 第一步：

   ```js
   const first = 1;
   console.log(first);
   ```

2. 第二步，检查上面的代码是否仍然属于第一项。

> 引用中的代码：
>
> ```python
> print("引用中的代码")
> ```

> [!example] 标注中的代码
> ```text
> 第一行
> 第二行
> ```

## RC-39 小表格与对齐

| 左对齐 | 居中对齐 | 右对齐 | 默认对齐 |
| :--- | :---: | ---: | --- |
| 甲 | 中 | 1 | 普通文字 |
| 乙 | 较长内容 | 22 | `code` |
| 丙 | 短 | 333 | **粗体** |
| 丁 | 空值 | 4444 | |

表格后面的正文不属于表格。

## RC-40 富文本单元格

字段 | 内容
--- | ---
强调 | **粗体**、*斜体*、~~删除~~、==高亮==
代码 | `const n = 1;`
普通竖线 | 左\|右
代码竖线 | `a\|b`
内部链接 | [[Quick Ask UI Test/alpha\|第一篇笔记]]
缺失链接 | [[RC-缺失笔记\|缺失目标]]
外部链接 | [示例网站](https://example.org/)
图片 | ![[__qa045-ui-demo/red.png\|24]]
数学 | $P(A\mid B)$ 与 $x_1^2$
换行 | 第一行<br>第二行
混合内容 | **结论**、`value`、$x+1$、[[test-note]]
特殊字符 | 中文 🧠 &amp; &lt; &gt;

## RC-41 宽表格与长单元格

| 编号 | 实验名称 | 模型名称 | 参数数量 | 输入长度 | 输出长度 | 准确率 | 召回率 | 备注 |
| ---: | :--- | :--- | ---: | ---: | ---: | ---: | ---: | :--- |
| 1 | 基准实验 | BaseModel | 100000 | 1024 | 256 | 91.2% | 88.4% | 第一组 |
| 2 | 增强实验 | ExtendedModel | 200000 | 4096 | 512 | 94.1% | 91.8% | 最后一列必须可见 |
| 3 | 消融实验 | AblationModel | 150000 | 2048 | 256 | 92.0% | 90.1% | 横向滚动到这里 |

| 类型 | 内容 | 结束标记 |
| --- | --- | --- |
| 长单词 | ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 | 右侧一 |
| 长中文 | 这是一个内容非常长的表格单元格用于观察在有限的宽度下文字如何分布以及表格是否拥有独立的横向滚动区域 | 右侧二 |
| 长链接 | https://example.org/verylongpath/abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghijklmnopqrstuvwxyz | 右侧三 |
| 长代码 | `veryLongIdentifierABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789` | 右侧四 |

## RC-42 嵌套表格

> 引用中的表格：
>
> | 位置 | 值 |
> | --- | ---: |
> | 引用 | 17 |
> | 第二行 | 18 |

- 清单中的表格：

  | 位置 | 值 |
  | --- | ---: |
  | 清单 | 27 |
  | 第二行 | 28 |

- 下一条列表内容。

> [!note] 标注中的表格
>
> | 位置 | 值 |
> | --- | ---: |
> | 标注 | 37 |
> | 第二行 | 38 |

## RC-43 多张表格与源码对应

只有表头的表格：

| 项目 | 数值 |
| --- | ---: |

这段文字不应被复制进上面的表格。

第一张重复表：

| 名称 | 值 |
| --- | --- |
| 相同 | 42 |

第二张重复表：

| 名称 | 值 |
| --- | --- |
| 相同 | 42 |

外观相似但内容不同：

| 名称 | 值 |
| --- | --- |
| 不同 | 99 |

末尾文字不属于表格。

## RC-44 表格源码匹配失败的独立样例

下面两段代码各自作为独立回答检查。复制围栏内部的内容即可。

第一段，混合 Markdown 表格与 HTML 表格：

```md
| Markdown 表格 | 数值 |
| --- | --- |
| 正文 | 1 |

<table><thead><tr><th>HTML 表格</th><th>数值</th></tr></thead><tbody><tr><td>正文</td><td>2</td></tr></tbody></table>
```

第二段，注释中的表格与可见 HTML 表格数量恰好相同：

```md
%%
| 隐藏 | 值 |
| --- | --- |
| 私有 | 9 |

%%

<table><tr><td>可见</td><td>1</td></tr></table>
```

主样例的普通表格检查到这里结束。

# 六、数学公式

## RC-45 行内公式

质能方程 $E=mc^2$ 是一个简单的行内公式。

希腊字母 $\alpha+\beta=\gamma$，上下标 $x_i^{(t+1)}$，分数 $\frac{a+b}{c+d}$。

平方根 $\sqrt{x^2+y^2}$ 与求和 $\sum_{i=1}^{n}i$。

紧邻中文的公式$x+y=z$以及公式后的中文。

多个连续公式：$a$、$b$、$c$、$a+b+c$。

货币和字面量：\$5、\$100、`$x^2$`。

普通价格为 $5.00 和 $6.00。

## RC-46 独立公式

单行独立公式：

$$a^2+b^2=c^2$$

多行独立公式：

$$
\int_0^1 x^2\,dx=\frac{1}{3}
$$

有限求和：

$$
\sum_{k=1}^{n} k=\frac{n(n+1)}{2}
$$

带分式的公式：

$$
f(x)=\frac{\sqrt{x^2+1}}{1+e^{-x}}
$$

公式结束后继续正文。

## RC-47 超长公式

长行内公式之前，$f(x)=a_0+a_1x+a_2x^2+a_3x^3+a_4x^4+a_5x^5+a_6x^6+a_7x^7+a_8x^8+a_9x^9+a_{10}x^{10}+a_{11}x^{11}+a_{12}x^{12}$，长行内公式之后仍有正文。

长独立公式：

$$
P(x)=a_0+a_1x+a_2x^2+a_3x^3+a_4x^4+a_5x^5+a_6x^6+a_7x^7+a_8x^8+a_9x^9+a_{10}x^{10}+a_{11}x^{11}+a_{12}x^{12}+a_{13}x^{13}+a_{14}x^{14}+a_{15}x^{15}
$$

短公式对照：

$$
x=1
$$

观察长短公式之间的间距。

## RC-48 对齐、矩阵与高公式

多行对齐：

$$
\begin{aligned}
f(x) &= (x+1)^2 \\
     &= x^2+2x+1 \\
f'(x) &= 2x+2
\end{aligned}
$$

矩阵：

$$
A=
\begin{pmatrix}
1 & 2 & 3 \\
4 & 5 & 6 \\
7 & 8 & 9
\end{pmatrix}
$$

分段函数：

$$
g(x)=
\begin{cases}
x^2, & x\geq 0 \\
-x, & x<0
\end{cases}
$$

高分式与上下边界：

$$
\left(
\frac{\displaystyle\sum_{i=1}^{n}\frac{1}{i^2}}
{\displaystyle\int_0^\infty e^{-x}\,dx}
\right)^{\frac{1}{2}}
$$

向量、重音和下括号：

$$
\widehat{y}=\vec{w}^{\,T}\vec{x}+
\underbrace{b_1+b_2+\cdots+b_n}_{\text{偏置项}}
$$

## RC-49 其他容器中的公式

- 第一项包含 $x_1+x_2$。
- 第二项包含独立公式。

  $$
  p(x)=\frac{1}{1+e^{-x}}
  $$

- 第三项检查公式之后的列表编号和缩进。

> 引用中的公式 $F=ma$。
>
> $$
> W=\int_a^b F(x)\,dx
> $$

> [!example] 标注中的公式
> 行内公式 $\sigma(x)$。
>
> $$
> \sigma(x)=\frac{1}{1+\exp(-x)}
> $$

| 名称 | 表达式 | 说明 |
| --- | --- | --- |
| 均值 | $\mu=\frac{1}{n}\sum_i x_i$ | 样本均值 |
| 条件概率 | $P(A\mid B)$ | 条件事件 |
| 向量范数 | $\lVert x\rVert_2$ | 二范数 |
| 长公式 | $a_0+a_1x+a_2x^2+a_3x^3+a_4x^4+a_5x^5+a_6x^6$ | 末列 |

## RC-50 错误公式与字面公式

未知指令：

$$
\renderCheckUnknownCommand{a+b}
$$

合法公式对照：

$$
a+b=c
$$

字面公式：`$\frac{1}{2}$` 与 `$$x^2$$`。

转义美元符号：\$x+y\$。

以下只有一个没有闭合的美元符号：

未完成的表达式 $x+1

这一段应该继续正常显示。

# 七、Mermaid 与原生扩展

## RC-51 流程图与图内链接

```mermaid
flowchart LR
    A["提出问题"] --> B{"找到笔记？"}
    B -->|是| C["打开笔记"]
    B -->|否| D["提示文件不存在"]
    C --> E["继续阅读"]
    D --> E
```

图内的内部链接：

```mermaid
flowchart TD
    A["test-note"] --> B["Quick Ask UI Test/alpha"]
    A --> C["RC-缺失笔记"]
    class A,B,C internal-link;
```

## RC-52 时序图

```mermaid
sequenceDiagram
    participant U as 用户
    participant Q as 快速提问
    participant M as 模型
    U->>Q: 发送问题
    activate Q
    Q->>M: 提交上下文
    activate M
    M-->>Q: 返回回答
    deactivate M
    Note over Q: 渲染 Markdown
    Q-->>U: 显示结果
    deactivate Q
```

## RC-53 其他图表类型

状态图：

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Running: 开始
    Running --> Completed: 完成
    Running --> Failed: 失败
    Failed --> Running: 重试
    Completed --> [*]
```

类图：

```mermaid
classDiagram
    class Note {
        +String title
        +String content
        +read()
    }
    class Answer {
        +String text
        +render()
    }
    Note --> Answer : provides
```

饼图：

```mermaid
pie title 时间分配
    "阅读" : 45
    "记录" : 30
    "复核" : 25
```

时间线：

```mermaid
timeline
    title 研究过程
    第一阶段 : 阅读材料
    第二阶段 : 设计实验
    第三阶段 : 整理结果
```

## RC-54 图表中的数学公式

双美元符号的流程图标签：

```mermaid
flowchart LR
    A["输入 $$x$$"] --> B["平方 $$x^2$$"]
    B --> C["结果 $$\frac{x^2}{2}$$"]
```

双美元符号的时序图标签：

```mermaid
sequenceDiagram
    participant A as 输入
    participant B as 输出
    A->>B: $$M_{t-1}$$
    B-->>A: $$C_t$$
```

单美元符号的历史回答对照：

```mermaid
flowchart LR
    A["当 $\varepsilon > 0$ 时"] --> B["存在 $\delta > 0$"]
```

## RC-55 无效图表

下面的图表故意存在语法错误。

```mermaid
flowchart LR
    A["开始"] --> B{
    B --> C["结束"]
```

错误图表之后的文字必须可见。

**后续 Markdown 仍然有效。**

```mermaid
flowchart LR
    X["正常"] --> Y["结束"]
```

## RC-56 延迟显示的图表和公式

> [!example]- 展开后查看图表与数学公式
> 下面是一个初始处于折叠区域中的图表。
>
> ```mermaid
> flowchart LR
>     A["输入"] --> B["处理"] --> C["输出"]
> ```
>
> 下面是一个较长的公式。
>
> $$
> y=b_0+b_1x+b_2x^2+b_3x^3+b_4x^4+b_5x^5+b_6x^6+b_7x^7+b_8x^8
> $$
>
> 展开后的最后一行。

标注之外的正文。

## RC-57 原生搜索结果

下面是一个限定在测试笔记目录内的查询。

```query
path:"Quick Ask UI Test"
```

查询之后的正文。

## RC-58 原生数据库视图

下面是一个仅列出两篇测试笔记的数据库视图。

```base
filters:
  or:
    - file.path == "Quick Ask UI Test/alpha.md"
    - file.path == "Quick Ask UI Test/beta.md"
views:
  - type: table
    name: 测试笔记
    order:
      - file.name
      - file.folder
```

数据库视图之后的正文。

# 八、组合检查

## RC-59 明暗主题与气泡底色

### 主题对照

普通文字、**粗体**、*斜体*、~~删除~~、==高亮== 和 `inline code`。

已存在的 [[Quick Ask UI Test/alpha|笔记链接]]，不存在的 [[RC-缺失笔记|笔记链接]]。

外部链接 [Obsidian](https://obsidian.md)，标签 #rendercheck。

> 引用包含 `代码`、**重要文字** 和 $E=mc^2$。

> [!warning] 注意事项
> 标注中的文字、图标和背景都应该清晰可辨。

- 普通列表项目
  - 嵌套项目
- [ ] 未完成
- [x] 已完成

| 第一列 | 第二列 | 第三列 | 第四列 |
| --- | :---: | ---: | --- |
| 中文 | `code` | 1 | ==重点== |
| **粗体** | 内容 | 22 | [[test-note]] |
| 普通 | 内容 | 333 | [[RC-缺失笔记]] |
| 最后 | 内容 | 4444 | 结束 |

```js
const theme = "light / dark";
const visible = true;
```

$$
\frac{a+b}{c+d}=\frac{1}{2}
$$

![[__qa045-ui-demo/red.png|48]]

最后一段检查气泡底部与正文之间的距离。

## RC-60 流式输出与完成状态

这是一个用于检查流式回答的简短片段。

回答开始时包含 **粗体**、==高亮==、`代码` 和 [[Quick Ask UI Test/alpha]]。

- 第一个项目
- 第二个项目
  - 嵌套项目

```js
const state = "streaming";
console.log(state);
```

| 阶段 | 内容 |
| --- | --- |
| 一 | 接收文字 |
| 二 | 渲染结果 |

行内公式 $a^2+b^2=c^2$。

$$
\int_0^1 x\,dx=\frac{1}{2}
$$

![[__qa045-ui-demo/red.png|48]]

```mermaid
flowchart LR
    A["开始"] --> B["生成"] --> C["完成"]
```

回答结束。最后一句应该只出现一次。
