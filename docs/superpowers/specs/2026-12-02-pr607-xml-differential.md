# PR-607 pre-commitment: XML as a generated BC differential (family `xml-dom`)

Coord PR-607, lethal-bugs, 2026-12-02. Written before any BC run. Branch `lethal/pr-607`.

## Why
- **The gap:** the generated BC differentials (PR-52 to PR-548) cover records, JSON and text, dates, FieldRef,
  numbers, transactions, zip, the test framework, I/O streams, FormatRegion, RecordRef, errors and temp records, events
  and interfaces, queries and reports, and value semantics. Not XML.
- **Why it matters:** DO's E-Documents area builds and parses XML, and R1275 already shows one XmlPort refusal closing
  the serve daemon.
- **Not duplicated:**
  - io-streams already holds about 11 XmlPort cells (Import and Export with SetSource, SetDestination and
    SetTableView).
  - y2-xml holds the refusal texts behind #7924.
  - So this family covers what neither does.

## The family: 115 cells, BC-check number 44, invented identifiers only (`XD`)

| group | cells | what |
|---|---|---|
| Dom | 31 | create and write; AddFirst, AddAfterSelf, AddBeforeSelf, Remove and ReplaceWith; attributes (set, reset, remove, count, get, namespaced); text, CDATA, comment and processing-instruction nodes; InnerText and InnerXml; child and descendant counts; name parts; parent; IsEmpty; a text node as an element; an invalid name; empty content |
| Decl | 6 | declarations: UTF-8 standalone, UTF-16, none, read back, none read back, round trip |
| Read | 12 | ReadFrom round trips (attribute order, self-closing), invalid, empty, two roots, comments, DOCTYPE, character references, attribute entities, CR LF in text, default whitespace |
| Opts | 5 | XmlReadOptions and XmlWriteOptions PreserveWhitespace, both ways |
| Escape | 23 | the five XML specials, æøå and €, in element text, in attribute values, and read back through InnerText (7 values × 3); a non-ASCII element name; a U+0001 control character |
| XPath | 13 | SelectNodes and SelectSingleNode: `//`, child axis, position, `last()`, attribute predicate, attribute node, `text()`, union, no match, relative from an element, invalid XPath, XmlNodeList past its end, document order |
| Ns | 11 | a default namespace with and without an XmlNamespaceManager; a mapped prefix; an unmapped prefix; `local-name()`; HasNamespace, LookupNamespace and LookupPrefix; namespace inheritance; built child namespaces; CreateNamespaceDeclaration |
| Port | 14 | XmlPort export (an attribute, a default namespace, repeated rows, the specials, an empty table) and import (repeated rows, an attribute, entities, a namespace present and absent, an unknown element, a Code too long), and R1275's two shapes (an InStream never created; an import with no SetSource) |

- **The answers:** each cell answers through `Error('V:[...]')`. Text values are written as they are; numbers and
  Booleans in format 9.
- **XmlPort exports** are read back through a helper that reads the stream line by line.
- **Culture:** no cell depends on the session's culture. The non-ASCII cells test XML escaping and encoding, not
  collation or formatting.

## Method (as PR-523 to PR-530)
1. al-runner `current` (edge-39aee3ead), `refusal-family.ts --family xml-dom`.
2. An Opus review of the cells before BC.
3. BC: a free bc1–bc3, leased, after `bc-linux-setup.ts`. The BC-check app is published and run through bcdev, then
   uninstalled with its data and unpublished. A doctor before and after. One heavy job at a time.
4. `--bc-tsv`, then `--join`, answer by answer.

## Pre-committed classification of every difference
- **Silent wrong answer:** both runtimes return a value, and the values differ. This is the top priority, filed
  upstream under the standing yes (a duplicate search first, an invented repro).
- **Refusal:** al-runner does not run the cell. Each is named by its refusal family in `v3-refusal-cost.ts`'s terms.
  Known refusals are not filed again: R1275's import with no SetSource is #8024.
- **Wrong error:** one runtime raises and the other returns a value. It is filed when a test can observe it.
- **Error text only:** both raise with different text. It is filed only if a test could tell, per the error-text
  filter.
- **Equal:** the same answer.

No per-cell outcome is predicted. The al-runner pass already ran: 113 answered, 2 refused (`ImportNoSource`, which
is R1275; and `XPath.ListGetPastEnd`, a new refusal text for XmlNodeList.Get past its end).
