import { writeZipArchive } from '../../../scripts/lib/zip-archive.ts';

export function buildNestedTocEpub(): Uint8Array {
  const spineItems = Array.from({ length: 4 }, (_, index) => {
    const id = 'sp' + String(index + 1);
    return (
      '<item id="' +
      id +
      '" href="text/' +
      id +
      '.xhtml" media-type="application/xhtml+xml"/>'
    );
  }).join('');
  return writeZipArchive([
    { path: 'mimetype', content: 'application/epub+zip' },
    {
      path: 'META-INF/container.xml',
      content:
        '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    },
    {
      path: 'OEBPS/content.opf',
      content:
        '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">urn:uuid:nested-redetect</dc:identifier><dc:title>粒度重算测试</dc:title><dc:language>zh-CN</dc:language></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>' +
        spineItems +
        '</manifest><spine><itemref idref="sp1"/><itemref idref="sp2"/><itemref idref="sp3"/><itemref idref="sp4"/></spine></package>',
    },
    ...Array.from({ length: 4 }, (_, index) => ({
      path: 'OEBPS/text/sp' + String(index + 1) + '.xhtml',
      content:
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>第' +
        String(index + 1) +
        '章 内容</h1><p>' +
        '正文内容用于模拟分页。'.repeat(200) +
        '</p></body></html>',
    })),
    {
      path: 'OEBPS/nav.xhtml',
      content:
        '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="text/sp1.xhtml">第一章 开始</a><ol><li><a href="text/sp2.xhtml">小节一</a></li><li><a href="text/sp3.xhtml">小节二</a></li></ol></li><li><a href="text/sp4.xhtml">第二章 结束</a></li></ol></nav></body></html>',
    },
  ]);
}

export function buildDenseFlatTocEpub(variant = ''): Uint8Array {
  const spineCount = 40;
  const items = Array.from({ length: spineCount }, (_, index) => {
    const id = 'dense' + String(index + 1);
    return (
      '<item id="' +
      id +
      '" href="text/' +
      id +
      '.xhtml" media-type="application/xhtml+xml"/>'
    );
  }).join('');
  const spine = Array.from(
    { length: spineCount },
    (_, index) => '<itemref idref="dense' + String(index + 1) + '"/>',
  ).join('');
  const nav = Array.from(
    { length: spineCount },
    (_, index) =>
      '<li><a href="text/dense' +
      String(index + 1) +
      '.xhtml">细碎小节 ' +
      String(index + 1).padStart(2, '0') +
      '</a></li>',
  ).join('');
  return writeZipArchive([
    { path: 'mimetype', content: 'application/epub+zip' },
    {
      path: 'META-INF/container.xml',
      content:
        '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    },
    {
      path: 'OEBPS/content.opf',
      content:
        '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">urn:uuid:dense-flat-' +
        variant +
        '</dc:identifier><dc:title>密集扁平目录测试' +
        variant +
        '</dc:title><dc:language>zh-CN</dc:language></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>' +
        items +
        '</manifest><spine>' +
        spine +
        '</spine></package>',
    },
    ...Array.from({ length: spineCount }, (_, index) => ({
      path: 'OEBPS/text/dense' + String(index + 1) + '.xhtml',
      content:
        '<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>细碎小节 ' +
        String(index + 1).padStart(2, '0') +
        '</h1><p>' +
        ('正文内容用于密集扁平目录自动识别回归。' + variant).repeat(30) +
        '</p></body></html>',
    })),
    {
      path: 'OEBPS/nav.xhtml',
      content:
        '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>' +
        nav +
        '</ol></nav></body></html>',
    },
  ]);
}
