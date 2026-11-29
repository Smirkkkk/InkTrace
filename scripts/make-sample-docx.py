#!/usr/bin/env python3
"""Write the InkTrace sample DOCX (A4, Chinese + Latin fonts, heading styles,
runs with mixed formatting, a table). Standard library only.

    python3 scripts/make-sample-docx.py services/server/assets/sample.docx
    python3 scripts/make-sample-docx.py --blank services/server/assets/blank.docx

The content is written for this project as demo material; it is not real research.
"""
import sys
import zipfile
from xml.sax.saxutils import escape

W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'

CONTENT_TYPES = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
</Types>"""

RELS = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>"""

DOC_RELS = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>"""

CORE = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>协作写作中的修改追踪（示例）</dc:title>
  <dc:creator>InkTrace</dc:creator>
</cp:coreProperties>"""

FONTS = '<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="SimSun" w:cs="Times New Roman"/>'

STYLES = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="{W}">
  <w:docDefaults>
    <w:rPrDefault><w:rPr>{FONTS}<w:sz w:val="24"/><w:szCs w:val="24"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault>
    <w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="360" w:lineRule="auto"/></w:pPr></w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/>
    <w:pPr><w:ind w:firstLineChars="200" w:firstLine="480"/><w:jc w:val="both"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:qFormat/>
    <w:pPr><w:ind w:firstLine="0" w:firstLineChars="0"/><w:jc w:val="center"/><w:spacing w:before="240" w:after="240"/></w:pPr>
    <w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="SimHei"/><w:b/><w:sz w:val="36"/><w:szCs w:val="36"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>
    <w:pPr><w:keepNext/><w:ind w:firstLine="0" w:firstLineChars="0"/><w:spacing w:before="360" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr>
    <w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="SimHei"/><w:b/><w:sz w:val="30"/><w:szCs w:val="30"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>
    <w:pPr><w:keepNext/><w:ind w:firstLine="0" w:firstLineChars="0"/><w:spacing w:before="240" w:after="80"/><w:outlineLvl w:val="1"/></w:pPr>
    <w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="SimHei"/><w:b/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr></w:style>
  <w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/>
    <w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:left w:w="108" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>
</w:styles>"""


def run(text, bold=False, italic=False):
    rpr = ''
    if bold or italic:
        rpr = '<w:rPr>' + ('<w:b/>' if bold else '') + ('<w:i/>' if italic else '') + '</w:rPr>'
    return f'<w:r>{rpr}<w:t xml:space="preserve">{escape(text)}</w:t></w:r>'


def para(runs, style=None):
    ppr = f'<w:pPr><w:pStyle w:val="{style}"/></w:pPr>' if style else ''
    if isinstance(runs, str):
        runs = [run(runs)]
    return f'<w:p>{ppr}{"".join(runs)}</w:p>'


def cell(text, width, bold=False):
    return (f'<w:tc><w:tcPr><w:tcW w:w="{width}" w:type="dxa"/></w:tcPr>'
            f'<w:p><w:pPr><w:ind w:firstLine="0" w:firstLineChars="0"/><w:jc w:val="center"/></w:pPr>{run(text, bold=bold)}</w:p></w:tc>')


def table(rows):
    widths = [2600, 2000, 2000, 2000]
    border = '<w:tblBorders>' + ''.join(
        f'<w:{side} w:val="single" w:sz="4" w:space="0" w:color="000000"/>'
        for side in ('top', 'left', 'bottom', 'right', 'insideH', 'insideV')) + '</w:tblBorders>'
    grid = '<w:tblGrid>' + ''.join(f'<w:gridCol w:w="{w}"/>' for w in widths) + '</w:tblGrid>'
    body = ''
    for i, r in enumerate(rows):
        body += '<w:tr>' + ''.join(cell(t, widths[j], bold=(i == 0)) for j, t in enumerate(r)) + '</w:tr>'
    return f'<w:tbl><w:tblPr><w:tblW w:w="8600" w:type="dxa"/><w:jc w:val="center"/>{border}</w:tblPr>{grid}{body}</w:tbl>'


BODY = [
    para('协作写作中的修改追踪：方法与初步验证', 'Title'),
    para('摘要', 'Heading1'),
    para([
        run('本文研究多人与agent共同编辑正式文档时的修改追踪问题。我们提出一种'),
        run('基于操作回执', bold=True),
        run('的方法，使每一处修改都能定位到作者与任务。该方法不依赖保存后的全文比较，而是在共享文档引擎内部记录每一个操作。'),
    ]),
    para('实验在30份真实文稿上进行。结果表明，该方法在不改变版式的前提下支持逐句查看来源，并能在撤回agent修改时保留合作者随后补充的文字。'),
    para('1 引言', 'Heading1'),
    para([
        run('正式文档通常由多位作者在较长时间内反复修改。导师的批注、合作者的补充与自动化工具的改写交织在一起，'),
        run('作者很难回答“这句话是谁、在哪个任务里改的”', italic=True),
        run('。现有工具多在保存后比较整份文件，无法说明修改发生的过程。'),
    ]),
    para('1.1 研究问题', 'Heading2'),
    para('本文关注三个问题：第一，如何让agent的每一次写入都有可验证的来源；第二，如何在多人同时编辑时避免agent覆盖他人的新内容；第三，如何有边界地撤回某个任务，而不破坏他人的后续编辑。'),
    para('2 方法', 'Heading1'),
    para([
        run('我们的方法包含三个部分：'),
        run('服务端分配的写入身份', bold=True),
        run('、带内容前置条件的操作入口，以及基于条目标识的撤回。当agent修改一句话时，系统先检查目标段落的版本；如果作者正在输入，agent会先处理其他段落。'),
    ]),
    para('表 1 列出了三种撤回策略在测试集上的表现。'),
    table([
        ['撤回策略', '保留后续编辑', '误删他人文字', '需人工对照'],
        ['整篇恢复', '否', '常见', '—'],
        ['按文本差异', '部分', '偶发', '较多'],
        ['按条目标识（本文）', '是', '未观察到', '少量'],
    ]),
    para('3 结论', 'Heading1'),
    para('该方法表明，修改追踪可以成为协作编辑的基础设施，而不是事后补救。下一步工作包括接入语言模型、要求清单与红线稿导出。'),
]

SECT = ('<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'
        '<w:pgMar w:top="1440" w:right="1800" w:bottom="1440" w:left="1800" w:header="851" w:footer="992" w:gutter="0"/>'
        '<w:docGrid w:type="lines" w:linePitch="312"/></w:sectPr>')

BLANK_BODY = [para('')]


def main(out, blank=False):
    body = BLANK_BODY if blank else BODY
    document = (f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
                f'<w:document xmlns:w="{W}"><w:body>{"".join(body)}{SECT}</w:body></w:document>')
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('[Content_Types].xml', CONTENT_TYPES)
        z.writestr('_rels/.rels', RELS)
        z.writestr('word/_rels/document.xml.rels', DOC_RELS)
        z.writestr('word/document.xml', document)
        z.writestr('word/styles.xml', STYLES)
        z.writestr('docProps/core.xml', CORE)
    print('wrote', out)


if __name__ == '__main__':
    args = [a for a in sys.argv[1:] if not a.startswith('--')]
    main(args[0] if args else 'sample.docx', blank='--blank' in sys.argv)
