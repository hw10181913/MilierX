<script setup lang="ts">
import { h, type VNodeChild } from "vue";
import { marked, type Token } from "marked";

const props = defineProps<{ content: string }>();

// Render only structural nodes. Raw HTML, link destinations and images never become DOM attributes.
function renderNote(tokens: Token[]): VNodeChild[] {
  return tokens.map((token): VNodeChild => {
    const children = () => renderNote("tokens" in token && token.tokens ? token.tokens : []);
    switch (token.type) {
      case "space": case "def": return null;
      case "heading": return h("h" + token.depth, children());
      case "paragraph": return h("p", children());
      case "strong": case "em": case "del": case "blockquote": return h(token.type, children());
      case "br": case "hr": return h(token.type);
      case "code": return h("pre", [h("code", token.text)]);
      case "codespan": return h("code", token.text);
      case "list": return h(token.ordered ? "ol" : "ul", renderNote(token.items));
      case "list_item": return h("li", children());
      case "checkbox": return token.checked ? "☑ " : "☐ ";
      case "image": return token.text || "图片";
      case "link": return children();
      case "text": return token.tokens ? children() : token.text;
      case "escape": return token.text;
      default: return token.raw;
    }
  });
}
function NotePreview() {
  try { return renderNote(marked.lexer(props.content, { breaks: true, gfm: true })); }
  catch { return h("pre", props.content); }
}
</script>

<template>
  <article aria-label="笔记预览" class="prose-note" tabindex="0">
    <NotePreview v-if="content.trim()" />
    <span v-else class="text-muted-foreground">暂无正文</span>
  </article>
</template>

<style scoped>
.prose-note { user-select: text; overflow-wrap: anywhere; white-space: pre-wrap; }
.prose-note :deep(:is(h1, h2, h3, h4, h5, h6)) { font-weight: 650; margin: 0.6em 0 0.3em; }
.prose-note :deep(h1) { font-size: 1.35rem; }
.prose-note :deep(h2) { font-size: 1.1rem; }
.prose-note :deep(:first-child) { margin-top: 0; }
.prose-note :deep(p) { margin-bottom: 0.6em; }
.prose-note :deep(:is(ul, ol)) { list-style: revert; padding-inline-start: 1.5em; }
.prose-note :deep(blockquote) { border-left: 3px solid var(--border); padding-left: 0.75em; color: var(--muted-foreground); }
.prose-note :deep(:is(pre, code)) { background: var(--muted); padding: 0.15em 0.3em; border-radius: 0.3rem; }
.prose-note :deep(pre) { padding: 0.7em; white-space: pre-wrap; }
</style>
