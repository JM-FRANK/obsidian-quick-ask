# Render check

A manual, by-eye check that Quick Ask renders Markdown the way Obsidian's Reading view does, in every place Quick Ask shows rendered Markdown.

## How to use it

1. In a test vault, open [render-check-sample.md](render-check-sample.md) as a note in Reading view. This is the baseline (B).
2. Get the same Markdown as a Quick Ask answer in the places listed below (A, R, T, P, S). The answer must contain the sample verbatim; a model asked to repeat it may change whitespace or syntax, so prefer a local test endpoint that returns the file as is.
3. Compare section by section. Each case has a heading with its ID (RC-01 to RC-60) in the sample.
4. Record the result per case, theme, width and place (see the record at the end).

The sample links to a few files. Create them in the test vault, with any content, or the related cases show missing links and embeds: `Quick Ask UI Test/alpha.md` starting with `# Alpha`, `Quick Ask UI Test/beta.md` starting with `# Beta`, `test-note.md`, `papers/paper.md`, a PDF at `papers/attention.pdf` and an image at `__qa045-ui-demo/red.png`. Links to deliberately missing notes are part of the sample.

The Source column refers to upstream Scholar Workbench tickets (QA-…) or to an Obsidian feature.

## Cases

### Scope and conventions

| Symbol | Surface |
|---|---|
| B | Obsidian Reading view, the baseline |
| A | Settled sidebar assistant answer, tinted background |
| R | Expanded reasoning body in the sidebar |
| T | Expanded transfer card answer in the sidebar |
| P | Selection exploration popup answer, untinted background |
| S | Streaming assistant answer in the sidebar and popup |
| All | B, A, R, T, P |
| Answers | A, T, P |

**Same as Reading view** means matching Markdown interpretation, visual hierarchy, formatting, colors, borders, indentation, element boundaries and content visibility, allowing for differences in available width and intentional Quick Ask typography.

Apply these checks throughout the suite:

- Compare at approximately equal content widths, then narrow and widen the sidebar and popup.
- Repeat in light and dark themes.
- Check both newly completed responses and reopened history.
- Keep the assistant bubble tint enabled. The popup provides an untinted comparison.
- Check that only elements intended to scroll horizontally do so.
- Check that the first and last elements have reasonable spacing against their container.
- Record differences separately for each surface. A correct popup does not establish that a sidebar answer is correct.

The syntax inventory follows the installed application's parser and the official [Obsidian Flavored Markdown](https://obsidian.md/help/obsidian-flavored-markdown), [basic formatting](https://obsidian.md/help/syntax), [advanced formatting](https://obsidian.md/help/advanced-syntax), [internal links](https://obsidian.md/help/links), [embeds](https://obsidian.md/help/embeds), and [HTML](https://obsidian.md/help/html) documentation.

### A. Typography and Markdown fundamentals

| ID | Area | Case | What the sample contains | Surfaces to check | Expected result | Source |
|---|---|---|---|---|---|---|
| RC-01 | Document | YAML frontmatter | Properties, aliases, tags, date, internal-link property | All | Reading view follows property settings. QA must not leak YAML as ordinary code, leave an empty toolbar or hide the following body. | Obsidian feature |
| RC-02 | Headings | Heading hierarchy | ATX H1–H6, Setext H1/H2, formatting inside headings | All | Same hierarchy and spacing as Reading view. R intentionally uses compact, equal-sized headings. | QA-042, QA-078 |
| RC-03 | Paragraphs | Breaks and whitespace | Consecutive paragraphs, soft break, two-space break, backslash break, HTML break, multiple spaces | All | Same as Reading view under the same strict-line-break setting. No extra gaps from rendered HTML whitespace. | QA-002, QA-078 |
| RC-04 | Inline formatting | Combined emphasis | Bold, italic, bold italic, nesting, strike, highlight, inline code | All | Same as Reading view, including code background, highlight contrast and nested formatting. | QA-078 |
| RC-05 | Escaping | Literal Markdown | Escaped punctuation, literal wiki links, escaped dollars, entities, double-backtick code | All | Literal characters remain literal. No unintended links, tags or math. | Obsidian feature |
| RC-06 | Comments | Hidden content | Inline and multiline `%%` comments, HTML comments, syntax inside code | All | Comments disappear. Literal comment syntax in code remains visible. | Obsidian feature |
| RC-07 | Separators | Thematic breaks | Hyphen, asterisk and underscore rules | All | Three visible separators with sensible spacing. No accidental Setext heading or frontmatter. | Obsidian feature |
| RC-08 | International text | Unicode and direction | Chinese, Japanese, Korean, Arabic, Hebrew, emoji, combining marks | All | Same glyphs, punctuation, direction and baseline behavior as Reading view. No clipping. | Obsidian feature |
| RC-09 | Overflow | Unbroken text | Long English identifier, continuous CJK, long URL, long inline code | All | Text remains readable within the surface. No whole-conversation horizontal overflow. | QA-078 |

### B. Lists, quotations and HTML

| ID | Area | Case | What the sample contains | Surfaces to check | Expected result | Source |
|---|---|---|---|---|---|---|
| RC-10 | Lists | Unordered and mixed nesting | Multiple bullet markers, three levels, mixed ordered children, loose items | All | Same bullets, indentation, continuation alignment and paragraph grouping as Reading view. | QA-078 |
| RC-11 | Lists | Ordered lists | Start at 7, repeated source numbers, parenthesis delimiter, continuation paragraphs | All | Correct starting number, numbering and nested indentation. | Obsidian feature |
| RC-12 | Tasks | Standard and custom statuses | Empty, checked, uppercase X, slash, dash, question, exclamation, nested tasks | All | Same checkbox appearance, checked states and theme-specific status styling. QA is read-only. | QA-078 |
| RC-13 | Blockquotes | Nested quotations | Three levels, multiple paragraphs, list, code, missing link | All | Same quotation bars, background, padding and nesting. No doubled gaps. | QA-078 |
| RC-14 | Callouts | Types and aliases | Standard callout families, aliases, title-only, titleless, custom type and metadata | All | Same icons, colors, title treatment and fallback behavior as Reading view. | Obsidian feature |
| RC-15 | Callouts | Folding and nesting | Initially open and closed callouts, nested callout, list, math and link | All | Correct initial fold state. Each disclosure operates independently and reveals correctly laid-out content. | Obsidian feature |
| RC-16 | HTML | Inline HTML | `kbd`, `sub`, `sup`, `u`, `mark`, `small`, `abbr`, `span`, `br`, `del`, `ins` | All | Same sanitized HTML appearance and inline alignment as Reading view. | Obsidian feature |
| RC-17 | HTML | Block HTML | `details`, `summary`, `div`, definition list, HTML quotation, literal Markdown inside HTML | All | Same block rendering and native disclosure behavior. Markdown inside HTML blocks follows the host's limitations. | Obsidian feature |

### C. Links, tags and footnotes

| ID | Area | Case | What the sample contains | Surfaces to check | Expected result | Source |
|---|---|---|---|---|---|---|
| RC-18 | Tags | Recognized and literal tags | Simple, nested, Unicode, numeric, hyphenated, underscored and escaped tags | All | Same recognition and styling as Reading view. Record tag-click behavior separately. | Obsidian feature |
| RC-19 | Footnotes | All forms | Named and numbered references, repeated references, inline footnotes, multiline definition, missing definition | All | Same numbering, footnote section, backlinks and formatting. Check navigation separately. | Obsidian feature |
| RC-20 | Internal links | Wiki links | Short names, full paths, `.md`, aliases, multiple links in a sentence | All | Same appearance. QA supports opening, preview, menu and dragging on owned links. | QA-078 |
| RC-21 | Internal links | Markdown links | Encoded spaces, angle-bracket path, relative and root paths, title, formatted label | All | Same visible labels and resolved appearance where source paths are equivalent. QA link interactions apply. | QA-078 |
| RC-22 | Internal links | Heading destinations | Known Alpha and Beta headings, aliases, Markdown fragments, nonexistent heading in existing file | All | Existing files remain resolved. Valid headings navigate correctly. Missing heading must not be mistaken for a missing file. | QA-078 |
| RC-23 | Internal links | Same-note anchors and blocks | Local heading, nested heading, paragraph block, list block, `#^id`, encoded fragment | All | B and note-origin P/T resolve against their source note. A/R without a source note may show unresolved links. | QA-078 |
| RC-24 | Internal links | Missing files | Missing wiki and Markdown links, aliases, missing heading/block targets, links inside formatting | All | Same unresolved styling as Reading view. QA click and middle-click show a notice without creating a file. No hover preview. | QA-078 |
| RC-25 | External links | URL forms | Inline link, autolink, bare URL, `www`, email, `mailto`, Obsidian URI, parentheses and query string | All | Same link recognition, styling, text and destination. QA must not classify these as missing Vault files. | Obsidian feature |
| RC-26 | References | Reference-style links | Full, collapsed and shortcut references, title, reference-style local path | All | Follow Reading view exactly, including how the installed version classifies reference-style local links. | Obsidian feature |
| RC-27 | File links | Non-Markdown destinations | PDF, PDF page and selection, image as ordinary link, paper note | All | Correct resolved appearance and destination. Ordinary file links must not become inline previews. | QA-078 |

### D. Embeds and media

| ID | Area | Case | What the sample contains | Surfaces to check | Expected result | Source |
|---|---|---|---|---|---|---|
| RC-28 | Note embeds | Complete notes | Wiki and Markdown embeds of small existing notes, including a note containing another link | All | Same embedded content and native boundaries as Reading view. Embedded links are handled once by their own view. | QA-078 |
| RC-29 | Note embeds | Partial and missing embeds | Existing headings, local heading/block embeds, missing note and missing section | All | Same content or host fallback given the same source path. No recursive expansion, duplicate handling or damaged following content. | QA-078 |
| RC-30 | Images | Local syntax and sizing | Wiki image, Markdown image, width, width × height, alt text, caption-like alias, oversized image | All | Same dimensions, aspect behavior and width constraints as Reading view. Loaded images in Answers open QA's viewer. | QA-043, QA-078 |
| RC-31 | Images | Nested placement | Images in a quotation, list, callout and inline sentence | All | Same containment and surrounding alignment. Answers support preview after delayed insertion. | QA-043 |
| RC-32 | Images | Linked images | Image inside an internal link and external link, adjacent text links | All | Ordinary image click in Answers opens the viewer. Modified click follows the surrounding link. Text links retain their own behavior. | QA-043, QA-078 |
| RC-33 | Images | External-resource and failure paths | Embedded data image, deliberately invalid image, optional network-image fixture | All | Compare loaded and failed appearances with B. Failed images must not open an empty QA viewer. | QA-043 |
| RC-34 | PDF | PDF embeds | Whole PDF, page 1, explicit height, page plus height | All | Same native viewer, bounded height and page behavior. PDF controls must not be treated as answer-image controls. | Obsidian feature |

### E. Code and tables

| ID | Area | Case | What the sample contains | Surfaces to check | Expected result | Source |
|---|---|---|---|---|---|---|
| RC-35 | Code | Basic code blocks | Unlabelled, `text`, `js`, `python`, unknown language | All | Native highlighting where supported. QA adds one upper-right copy action per code block. | QA-017 |
| RC-36 | Code | Alternative fences | Tilde fence, four-backtick fence containing triple backticks, indented code, empty block, trailing blank line | All | Correct literal contents. QA copies block bodies without outer fences and preserves actual trailing blank lines. | QA-017 |
| RC-37 | Code | Very long lines | Long JS string, indentation, tabs/spaces, Unicode, Markdown-like code | All | QA provides local horizontal scrolling. Copy action stays visible at the upper right. No duplicate native buttons. | QA-017 |
| RC-38 | Code | Nested code | Code inside list, quote and callout | All | Correct containment, syntax highlighting and indentation. Copy returns the corresponding code body only. | QA-017 |
| RC-39 | Tables | Small aligned table | Four columns, left/center/right/default alignment, multiple rows, empty cell | All | Reading view cell styling and natural width. A/T adapt border color to their tint. No odd/even header mismatch. | QA-017, QA-078 |
| RC-40 | Tables | Rich cells | Emphasis, code, escaping, wiki alias, missing link, image, math, HTML break, no outer pipes | All | Same cell contents and alignments. QA copies original Markdown, including escapes. Links and loaded answer images remain interactive. | QA-017, QA-043, QA-078 |
| RC-41 | Tables | Wide table | Many columns, long words, long cell, long URL, numeric values | All | QA scrolls the table locally. Natural content width is retained. Toolbar remains stationary and cells are not cut off. | QA-017, QA-078 |
| RC-42 | Tables | Nested tables | Tables inside quotation, list and callout | All | Same nesting as B. QA copies standalone Markdown tables without their outer quote/list prefixes. | QA-017 |
| RC-43 | Tables | Source identification | Header-only table, duplicate tables, similarly structured tables with different values | All | Correct source for every copy button, including duplicates. No following prose copied. | QA-017 |
| RC-44 | Tables | Source mismatch protection | Two isolated fixtures for mixed HTML/Markdown and comments containing tables | All, separate run | When correspondence is uncertain, QA disables copying with an explanation. It must never copy a different or hidden table. | QA-017 |

### F. Mathematics

| ID | Area | Case | What the sample contains | Surfaces to check | Expected result | Source |
|---|---|---|---|---|---|---|
| RC-45 | Math | Inline formulas | Short expressions, fractions, indices, Greek letters, punctuation, currency and escaped dollars | All | Same MathJax appearance. No inline toolbar, unnecessary scrollbar or vertical arrows. | QA-031 |
| RC-46 | Math | Display formulas | Single-line and multiline display syntax, integral, sum, fraction | All | Same formula appearance. QA provides a per-formula source toggle. Copy is available in source mode. | QA-031 |
| RC-47 | Math | Horizontal overflow | Very long inline and display expressions | All | Keep font size. Local horizontal scrolling only. Thin overlay scrollbar appears only for actual overflow, without changing formula height. | QA-031, QA-038 |
| RC-48 | Math | Complex layout | Aligned equations, matrix, cases, tall delimiters, accents and underbrace | All | Same alignment and mathematical structure. No cropped ascenders, descenders, matrix rows or delimiters. | QA-031 |
| RC-49 | Math | Nested contexts | Inline and display math inside lists, quotation and callout, math in table | All | Same nesting and legibility. Local scrolling and source controls stay within their containing element. | QA-031, QA-017 |
| RC-50 | Math | Invalid and literal formulas | Unknown command, unmatched dollar, literal math in code, escaped delimiters | All | Match the host's rendering/error fallback. Subsequent Markdown remains intact. | Obsidian feature |

### G. Mermaid and host extensions

| ID | Area | Case | What the sample contains | Surfaces to check | Expected result | Source |
|---|---|---|---|---|---|---|
| RC-51 | Mermaid | Flowchart and links | Branching diagram, Chinese labels, valid and missing internal-link nodes | All | Match native diagram. QA fits width, adds zoom/source/copy, and handles generated internal links. | QA-033, QA-078 |
| RC-52 | Mermaid | Sequence diagram | Participants, request, response, activation and note | All | Correct sequence, arrows, labels and spacing. QA zoom shows the complete diagram. | QA-033 |
| RC-53 | Mermaid | Other diagram types | State diagram, class diagram, pie chart, timeline | All | Match host support for each type. Actions operate independently on each diagram. | QA-033 |
| RC-54 | Mermaid | Mathematics inside diagrams | Double-dollar flowchart and sequence labels, fraction, single-dollar comparison | All | Compare with 1.13.7's native Mermaid output. Original and zoomed diagram must agree. QA preserves original source. | QA-046 |
| RC-55 | Mermaid | Broken diagram | Invalid flowchart surrounded by valid Markdown and valid diagram | All | B displays host error. QA shows local failure feedback and copyable source, without losing surrounding content. | QA-033, QA-043 |
| RC-56 | Mermaid | Delayed rendering | Initially collapsed callout containing diagram and display math | All | Opening and resizing produce valid visuals when the host can render them. Trust prompt remains usable until permission is granted. | QA-033, QA-043 |
| RC-57 | Search | Embedded query | Native `query` code block restricted to the test-note folder | All | B displays embedded search when available. Record the current QA code-block fallback separately. | Obsidian feature |
| RC-58 | Bases | Embedded base | Native `base` YAML code block restricted to test notes | All | Compare native Bases rendering with B when enabled. No duplicate controls or double-handled links. | Obsidian feature, QA-078 |

### H. Cross-cutting regressions

| ID | Area | Case | What the sample contains | Surfaces to check | Expected result | Source |
|---|---|---|---|---|---|---|
| RC-59 | Theme | Combined visual comparison | Heading, emphasis, inline code, resolved/missing links, quote, callout, table, code, formula and image together | All | Legible in both themes. A/T retain visible table borders against tint. P remains untinted. No spacing or contrast regressions. | QA-078 |
| RC-60 | Lifecycle | Streaming and settlement | Chinese prose, formatting, link, fenced code, table, math, image and Mermaid in succession | A, P, S, R, T | S shows raw streamed text. Once settled, A/P render Markdown. R renders lazily and can update while open. T contains completed answers. | QA-002, QA-042, QA-049, QA-054 |

## Manual setups and interactions

### Preparing identical content on each surface

For a repeatable comparison, use a deterministic test response containing the sample verbatim. Asking a real model to reproduce it can introduce differences in whitespace, syntax, escaping and content.

| Setup ID | Surface | How to prepare | What to verify |
|---|---|---|---|
| M-01 | Reading view | Open the sample as a root-level test Vault note in Reading view. Start with the default theme and default typography. | Establish the baseline before changing QA settings. |
| M-02 | Sidebar answer | Have the existing test response mechanism return the complete sample as one assistant message. | Compare all 60 cases. Check the first and last paragraphs and whole-answer copy. |
| M-03 | Reasoning | Return the sample, or selected sections, as actual visible reasoning text. Expand the process disclosure and reasoning item. | Compact headings and typography are intentional. Check that Markdown appears only when opened and remains usable after reopening. |
| M-04 | Transfer card | Start an exploration from the sample note. Complete an answer containing the sample. Drag the exploration export control into the sidebar conversation, send the next question, then expand the resulting card. | Check the first expansion, subsequent expansion, answer tint, original source path and history replay. |
| M-05 | Popup | Select text in the baseline note and invoke selection exploration. Return the sample as its answer. | Compare with B and A. Check that the popup remains untinted. |
| M-06 | Sidebar-origin popup | Start a second exploration from text inside a settled sidebar answer. | Compare source-dependent links with M-05. This exploration has no originating Markdown note path. |
| M-07 | Streaming | Return RC-60 in small delayed chunks, splitting inside formatting delimiters, links, table rows, formulas and fences. | Raw text during generation. Complete Markdown after settlement. No duplicated text, lingering cursor or duplicate toolbar. |

The distinction between M-05 and M-06 matters for same-note anchors and relative paths. The [internal link syntax](https://obsidian.md/help/links) relies on the source file when resolving local destinations.

### Theme, width and layout matrix

| Setup ID | Change | Cases | Expected result |
|---|---|---|---|
| M-08 | Light theme, default assistant tint | All, especially RC-39–43 and RC-59 | Visible borders and readable text. Table headers follow the host theme consistently. |
| M-09 | Dark theme, default assistant tint | All, especially RC-04, 14, 30, 39, 45–56, 59 | No disappearing borders, dark-on-dark math, unreadable syntax or Mermaid labels. |
| M-10 | Stronger contrasting assistant tint | RC-04, 13–15, 35–43, 59 | A/T retain visible boundaries and contrast. P remains unaffected. |
| M-11 | Narrow sidebar, approximately 260–320 px | RC-09, 10–15, 28–49, 51–59 | Local overflow remains operable. No content pushes the entire conversation sideways. |
| M-12 | Widen to approximately 600–800 px, then narrow again | RC-37, 41, 47–49, 51, 56 | Scrollbars disappear when unnecessary and return when required. No stale measurements. |
| M-13 | Increase QA font size, line height and paragraph spacing | RC-02–04, 10–15, 35–49, 59 | QA typography settings remain effective without breaking nested structures. |
| M-14 | Change the Obsidian theme or enable a theme with striped tables and custom statuses | RC-12, 14, 39–43, 59 | Theme-specific formatting matches B, apart from intentional tint adjustments. |
| M-15 | Toggle Strict line breaks, then reopen both renderings | RC-03, 13, 19 | Soft breaks follow the setting. Explicit hard breaks remain effective. |
| M-16 | Toggle heading/list folding, indent guides and document properties | RC-01, 02, 10–12 | Record Reading-view-only controls separately. Compare underlying content and indentation. |
| M-17 | Enable right-to-left document direction | RC-08, 10–13, 39, 45 | Check mixed direction, marker positioning, formula direction and clipping. |
| M-18 | Open a separate Obsidian window | RC-20–34, 45–56 | Hover previews and viewers appear in the originating window. Focus returns correctly. |

### Code, tables and clipboard

| Setup ID | Action | Expected result |
|---|---|---|
| M-19 | Hover each code block, display formula, Mermaid diagram and table. Repeat with keyboard navigation. | One appropriate toolbar appears. Code, formulas and diagrams use translucent overlay controls. Tables retain their reserved toolbar area. |
| M-20 | Copy every code variant in RC-35–38 into a plain-text comparison area. | Exact block body, without outer fences. Indentation and genuine trailing blank lines survive. |
| M-21 | Horizontally scroll RC-37 and RC-41 to the far end, then copy. | Toolbar stays accessible at the visible upper right. Copy returns the entire object. |
| M-22 | Copy RC-39–43 one table at a time. | Exact Markdown syntax, alignment, escaping and content. Nested tables omit outer quote/list prefixes. No adjacent prose. |
| M-23 | Run the first RC-44 fixture as a separate answer. | Mixed HTML/Markdown table count mismatch disables table copying with a useful explanation. Whole-answer copy remains available. |
| M-24 | Run the second RC-44 fixture as a separate answer. | The visible HTML table must never copy the hidden Markdown table. |
| M-25 | Repeat a copy several times within one second. Switch sessions immediately after copying. | Green check appears briefly and resets correctly. No stale check survives on a different message. |
| M-26 | Test a clipboard write failure in an environment where clipboard access is unavailable. | Failure notice without a false successful-copy check. |
| M-27 | Supply the table fixture separately with CRLF, trailing spaces, tabs and Unicode. | Clipboard preserves original Markdown table line endings and whitespace. |
| M-28 | Copy the whole answer after toggling individual formulas and diagrams to source mode. | Original assistant Markdown is returned. Display state does not alter stored content. |

### Internal links, tags and footnotes

Use RC-18–29, the table in RC-40 and the linked diagram in RC-51.

| Setup ID | Action | Expected result |
|---|---|---|
| M-29 | Single-click an existing internal link. | Opens the file in the current tab. |
| M-30 | Ctrl/Cmd-click, then middle-click. | Opens in a new tab. |
| M-31 | Ctrl/Cmd+Alt-click, then Ctrl/Cmd+Alt+Shift-click. | Split and new-window behavior follows Obsidian's modifier handling. |
| M-32 | Open the Alpha and Beta heading links and RC-23 block links. | Correct destination, including the subpath when a source file exists. |
| M-33 | Enable Page preview. Test with and without its required modifier for Quick Ask. | Existing links follow the configured preview policy. Missing links produce no preview. |
| M-34 | Right-click an existing internal link. | New-tab and right-split actions appear. Native file-menu extensions can contribute additional actions. QA intentionally does not recreate every native menu item. |
| M-35 | Drag an existing link into a disposable test note with Wikilinks enabled, then disabled. | Inserted text follows the Vault's link-format setting. |
| M-36 | Select text spanning a link and drag the selection. Repeat with an unrelated selection elsewhere. | The spanning selection drags as text. An unrelated selection does not prevent ordinary link dragging. |
| M-37 | Click and middle-click a missing file link. | One missing-file notice. No file creation, navigation or hover preview. |
| M-38 | Right-click a missing file. | Native-style create-file action only. Creation and dragging are deliberately allowed to follow native behavior. |
| M-39 | In an isolated disposable fixture, create a missing target, then rename and remove it. | Existing rendered roots update their unresolved styling after the Vault metadata resolves. |
| M-40 | Use the PDF link inside the `test-note` embed. | Exactly one native navigation. No duplicate QA menu, preview or open action. |
| M-41 | Click a tag, footnote number and backlink. Hover a footnote. | Compare with B. Record differences in search, navigation, scrolling, highlighting and hover preview independently. |
| M-42 | Hover an existing link, then close the popup or collapse the reasoning section. | No orphaned preview remains. |

For a non-destructive inspection, stop M-38 after checking the menu. M-39 requires a disposable note and an explicit decision to change the test Vault.

### Images and PDF

| Setup ID | Action | Expected result |
|---|---|---|
| M-43 | Click every loaded image in RC-30–32 and RC-40. | A/T/P open the existing QA image viewer using the displayed resource. |
| M-44 | Compare ordinary and modified clicks on linked images. | Ordinary click opens the viewer. Modified click follows the link without opening the QA viewer. |
| M-45 | Click failed images, Mermaid diagrams, formulas and PDF controls. | No inappropriate image viewer. Mermaid uses its own zoom control. |
| M-46 | Open an image and use Ctrl/Cmd+wheel, pinch, `+`, `-`, pan and drag. | Zoom stays usable, content remains reachable, and the viewer does not scroll the underlying conversation unexpectedly. |
| M-47 | Close through Escape, background click and close control. | Viewer closes once and restores appropriate focus. |
| M-48 | Reopen history containing native image embeds or delayed images. | Loaded images still preview correctly without duplicate handlers. |
| M-49 | Run the optional network-image line from RC-33 separately while connected, then in an unavailable-network scenario. | Compare loading and failure with B. Successfully loaded remote images use the same QA viewer. |
| M-50 | Scroll the embedded PDF, operate its controls, and compare the explicit heights. | Embedded viewer works independently of conversation scrolling. The one-page fixture remains on page 1. |

### Math and Mermaid

| Setup ID | Action | Expected result |
|---|---|---|
| M-51 | Hover short and long inline formulas. | No toolbar. Short formulas have no visible scroll controls or vertical arrows. |
| M-52 | Scroll the long formulas horizontally and drag the thin scrollbar. | Formula and scrollbar move together. Surrounding text stays in place. |
| M-53 | Widen and narrow the sidebar around the overflow threshold. | Scrollbar visibility changes without changing natural formula height. |
| M-54 | Toggle one display formula into source mode, select its contents, copy, then restore it. | Only that formula changes. Source has standardized dollar delimiters. Other formulas remain rendered. |
| M-55 | Toggle and copy every Mermaid diagram, then zoom it. | Each action targets the correct diagram. Copy excludes fences. Zoom disappears in source mode. |
| M-56 | Compare RC-54 in normal and enlarged views in both themes. | Math, fonts, labels, arrows and colors remain consistent with the host's successfully rendered original. |
| M-57 | Open the sample in a test Vault where Mermaid has not yet been trusted. | The native trust prompt is visible and usable. QA does not prematurely classify it as an error. |
| M-58 | Grant trust while several answer roots contain pending diagrams. | Pending diagrams refresh in place. Valid diagrams render, invalid diagrams show their local fallback. Existing prose remains intact. |
| M-59 | Open RC-56 after initial rendering, then collapse and reopen it. | Deferred diagram and formula layout recover correctly, with no persistent erroneous fallback or duplicate toolbar. |
| M-60 | Reopen a saved session after changing several diagrams to source mode. | Original answers remain unchanged. Temporary visual modes reset appropriately. |

The Mermaid math regression should use the installed version as the authority. QA-046 includes later 1.15.1/Pele-specific history that does not describe the installed 1.13.7 renderer.

### Streaming, history and surface lifecycle

| Setup ID | Action | Expected result |
|---|---|---|
| M-61 | Interrupt streaming halfway through a code fence, formula, table and Mermaid block in separate runs. | No crash, lost previous content or mixed render state. Record the terminal behavior of each surface. |
| M-62 | Expand reasoning while it is still receiving content, then close and reopen it. | Open reasoning updates as throttled Markdown. Closed reasoning does not retain a live rendered body. |
| M-63 | Reopen a historical conversation containing the full sample. | Newly rendered and historical answers have equivalent formatting and controls. |
| M-64 | Create enough turns to load previous history pages, including answers with long formulas and delayed embeds. | Loading older messages does not unexpectedly move the current reading position. Visual controls remain usable. |
| M-65 | Scroll upward during a streamed answer and during its final Markdown layout. | Automatic following respects the user's reading position. Returning to the bottom resumes following. |
| M-66 | Minimize and restore a popup while it is streaming. | Received text and final Markdown are preserved. The answer does not render twice. |
| M-67 | Transfer a multi-turn or branched exploration. Expand and collapse its card repeatedly. | Completed answers render independently. Structural ancestor entries do not acquire fabricated answer content. |
| M-68 | Select a sentence containing formatting in a popup answer and ask a follow-up. | The quoted passage highlight remains aligned with rendered text. It does not include hidden source controls or damage Markdown. |
| M-69 | Switch sessions or close a view while diagrams, embeds or copy operations are pending. | No stale visual updates, ghost previews, duplicate buttons or unresponsive interactions. |

### Additional host features requiring other fixtures

These belong in the manual suite but cannot all have working examples within the six supplied files.

| Feature | Required setup | Example syntax | Check |
|---|---|---|---|
| Cross-note block embed | A second disposable note containing `目标段落。 ^rc-external` | `![[目标笔记#^rc-external]]` | Correct block content and source-relative links. |
| Cross-note block link | Same second note | `[[目标笔记#^rc-external\|目标段落]]` | Navigation reaches the exact paragraph. The backslash shown here escapes the table delimiter. |
| Duplicate filenames | Two disposable folders containing same-named notes | `[[同名笔记]]` | Resolution depends on the source path. |
| Relative parent path | Place the sample in a nested test folder | `[上级笔记](../test-note.md)` | Matches B with an equivalent originating path. |
| Audio embed | A supported local audio fixture | `![[sample.ogg]]` | Native player and playback controls remain usable. |
| Video embed | A supported local video fixture | `![[sample.mp4]]` | Correct dimensions, player controls and fullscreen behavior. |
| Canvas embed | A disposable Canvas file | `![[sample.canvas]]` | Native Canvas preview and opening behavior. |
| External base file | Bases enabled and a disposable `.base` file | `![[sample.base]]` | Native view and nested links work independently. |
| Named base view | A `.base` file with multiple views | `![[sample.base#Table]]` | Correct view selection. |
| Web-page embed | Network access and a page that allows framing | `<iframe src="https://example.org" width="100%" height="200"></iframe>` | Compare host sanitization, permitted loading and failure behavior. |
| Remote video embed | Network access and a supported embed URL | Host-supported video embed syntax | Compare native player behavior with Reading view. |
| Alternate image formats | Local JPEG, WebP, GIF and SVG fixtures | Native image embed syntax | Aspect ratio, animation where supported, transparency and preview. |
| PDF multi-page navigation | A PDF containing several pages | `![[sample.pdf#page=3&height=300]]` | Initial page, navigation and scrolling. |
| Image disappearance | A disposable local image referenced by an existing answer | Native image embed syntax | Failure state, layout recovery and preview exclusion. |
| HTML sanitization | Isolated HTML fixture with harmless unsupported attributes and elements | A standalone HTML comparison block | Compare the sanitized output with Reading view. |

The official [embed documentation](https://obsidian.md/help/embeds) covers native media, PDF and Canvas embedding. [Bases documentation](https://obsidian.md/help/bases/create-base) covers inline base definitions and file-based embeds.

## Suggested acceptance record

A compact record makes repeated visual reviews easier to compare.

| Case | Theme | Width | Baseline | A | R | T | P | S | Observation |
|---|---|---|---|---|---|---|---|---|---|
| RC-39 | Light | 320 px | — | | | | | N/A | |
| RC-39 | Dark | 320 px | — | | | | | N/A | |
| RC-47 | Dark | 280 px | — | | | | | N/A | |
| RC-60 | Light | 360 px | — | | | | | | |

Suggested values: `Pass`, `Difference`, `Defect`, `Blocked`, `N/A`.

Use `Difference` for an intentional QA behavior or an unclassified discrepancy. This avoids conflating a deliberate source toolbar or compact reasoning typography with a rendering regression.
