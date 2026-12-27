/**
 * Just enough of a page for react-dom to mount a component in the node test
 * environment, so state, effects and re-renders are the real ones. Nothing is
 * laid out. Tests press things through the handlers React attached to a node.
 */
class MiniNode {
  childNodes: MiniNode[] = [];
  parentNode: MiniNode | null = null;
  style: Record<string, unknown> = {};
  attributes: Record<string, string> = {};
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  ownerDocument: unknown;
  constructor(
    public nodeType: number,
    public nodeName: string,
    public data = ''
  ) {
    (this.style as { setProperty?: unknown }).setProperty = () => {};
  }
  get tagName() {
    return this.nodeName;
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): MiniNode | null {
    const all = this.parentNode?.childNodes ?? [];
    return all[all.indexOf(this) + 1] ?? null;
  }
  get nodeValue() {
    return this.data;
  }
  set nodeValue(v: string) {
    this.data = v;
  }
  get textContent(): string {
    return this.nodeType === 3 ? this.data : this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    this.childNodes = [];
    if (v) this.appendChild(new MiniNode(3, '#text', v));
  }
  insertBefore(node: MiniNode, before: MiniNode | null) {
    node.parentNode?.removeChild(node);
    const at = before ? this.childNodes.indexOf(before) : this.childNodes.length;
    this.childNodes.splice(at, 0, node);
    node.parentNode = this;
    return node;
  }
  appendChild(node: MiniNode) {
    return this.insertBefore(node, null);
  }
  removeChild(node: MiniNode) {
    this.childNodes = this.childNodes.filter((c) => c !== node);
    node.parentNode = null;
    return node;
  }
  setAttribute(k: string, v: string) {
    this.attributes[k] = String(v);
  }
  removeAttribute(k: string) {
    delete this.attributes[k];
  }
  hasAttribute(k: string) {
    return k in this.attributes;
  }
  addEventListener() {}
  removeEventListener() {}
  focus() {}
}

export type PageNode = MiniNode;

/** Installs `window` and `document`; returns the element to mount into. */
export function installMiniDom(): PageNode {
  const g = globalThis as Record<string, any>;
  const make = (type: number, name: string, data = '') => {
    const node = new MiniNode(type, name, data);
    node.ownerDocument = g.document;
    return node;
  };
  const doc: any = new MiniNode(9, '#document');
  doc.createElement = (tag: string) => make(1, tag.toUpperCase());
  doc.createElementNS = (_ns: string, tag: string) => make(1, tag);
  doc.createTextNode = (text: string) => make(3, '#text', text);
  doc.createComment = (text: string) => make(8, '#comment', text);
  doc.activeElement = null;
  g.document = doc;
  g.window = g;
  g.HTMLElement = MiniNode;
  g.HTMLIFrameElement = class {};
  g.location ??= { origin: 'https://tower.example.com', protocol: 'https:' };
  doc.defaultView = g;
  doc.documentElement = make(1, 'HTML');
  doc.body = make(1, 'BODY');
  g.IS_REACT_ACT_ENVIRONMENT = true;
  return make(1, 'DIV');
}

/** The props React rendered a node with, handlers included. */
export function propsOf(node: PageNode): Record<string, any> {
  const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  return key ? (node as unknown as Record<string, any>)[key] : {};
}

export function findAll(root: PageNode, test: (n: PageNode) => boolean): PageNode[] {
  return [
    ...(test(root) ? [root] : []),
    ...root.childNodes.flatMap((c) => findAll(c, test)),
  ];
}
