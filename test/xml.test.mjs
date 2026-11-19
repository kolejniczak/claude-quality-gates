import { describe, expect, test } from 'vitest';
import { parseXml } from '../runner/xml.mjs';

/**
 * @param {string} name
 * @param {Record<string, string>} [attrs]
 * @param {import('../runner/xml.mjs').XmlElement[]} [children]
 * @returns {import('../runner/xml.mjs').XmlElement}
 */
const el = (name, attrs = {}, children = []) => ({ name, attrs, children });

describe('parseXml', () => {
  test.each([
    ['a leading BOM is skipped', '\uFEFF<a/>', el('a')],
    ['a declaration, comment and processing instruction are skipped', '<?xml version="1.0"?><!-- <b/> --><?pi x?><a/>', el('a')],
    ['a CDATA section is skipped, even when it holds markup', '<a><![CDATA[<b>]]></a>', el('a')],
    ['a CDATA section ends at ]]>, not at its first >', '<a><![CDATA[ > <b/> ]]></a>', el('a')],
    ['a DOCTYPE is skipped', '<!DOCTYPE a><a/>', el('a')],
    ['text between tags is ignored', '<a>text<b/>more</a>', el('a', {}, [el('b')])],
    ['a self-closing tag may have space before the slash', '<a />', el('a')],
    ['the name of a closing tag is trimmed', '<a></a >', el('a')],
    ['attribute values may be double- or single-quoted', `<a x='1' y="2" z = "3"/>`, el('a', { x: '1', y: '2', z: '3' })],
    [
      'hex, decimal and named entities are decoded in attribute values',
      '<a v="&#x41;&#66;&lt;&gt;&amp;&quot;&apos;"/>',
      el('a', { v: 'AB<>&"\'' }),
    ],
    [
      'elements nest, and siblings keep their order',
      '<a><b><c/></b><d k="v"><e></e></d></a>',
      el('a', {}, [el('b', {}, [el('c')]), el('d', { k: 'v' }, [el('e')])]),
    ],
  ])('%s', (_, text, tree) => {
    expect(parseXml(text)).toEqual(tree);
  });

  test.each([
    ['an unterminated tag', '<a><b', 'Unterminated tag at offset 3'],
    ['an unterminated tag after a BOM, counted without the BOM', '\uFEFF<a', 'Unterminated tag at offset 0'],
    ['a closing tag that does not match', '<a></b>', 'Mismatched closing tag </b> at offset 3'],
    ['a closing tag with nothing open', '</a>', 'Mismatched closing tag </a> at offset 0'],
    ['an empty tag', '<a><></a>', 'Malformed tag at offset 3'],
    ['two root elements', '<a/><b/>', 'More than one root element'],
    ['an element that is never closed', '<a><b></b>', 'Unclosed element <a>'],
    ['an empty document', '', 'No root element'],
    ['a document of text and markup only', 'text <!-- c -->', 'No root element'],
    ['an unknown entity', '<a v="&nope;"/>', 'Unknown XML entity &nope;'],
    ['an unknown entity in a second root, before the second root', '<a/><b v="&nope;"/>', 'Unknown XML entity &nope;'],
    ['an unterminated comment', '<a><!-- x</a>', 'Unterminated markup at offset 3'],
    ['an unterminated processing instruction', '<?xml version="1.0"', 'Unterminated markup at offset 0'],
    ['an unterminated CDATA section', '<a><![CDATA[x', 'Unterminated markup at offset 3'],
    ['an unterminated DOCTYPE', '<!DOCTYPE a', 'Unterminated markup at offset 0'],
  ])('%s is refused', (_, text, message) => {
    expect(() => parseXml(text)).toThrow(new Error(message));
  });
});
