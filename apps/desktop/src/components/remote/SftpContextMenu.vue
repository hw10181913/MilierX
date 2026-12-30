<script setup lang="ts">
import { computed, type Component } from "vue";
import {
  RefreshCw, Upload, FolderUp, FilePlus, FolderPlus, Download, Copy, CopyPlus, Scissors, ClipboardPaste,
  SquareTerminal, EllipsisVertical, Trash2, Pencil, LockKeyhole, FileArchive, MonitorDown, FolderInput, TextCursorInput,
} from "@lucide/vue";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator,
  DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuPortal,
} from "@/components/ui/dropdown-menu";
import { fileShortcut, type FileRow, type SftpCommand } from "@/lib/remote/sftpActions";

const props = defineProps<{
  anchor: { getBoundingClientRect: () => DOMRect };
  entry?: FileRow;
  canPaste: boolean;
  terminal: boolean;
}>();
const emit = defineEmits<{ close: []; escape: []; command: [command: SftpCommand] }>();
type Item = { label: string; icon: Component; command: SftpCommand; shortcut?: string; disabled?: boolean };
type Submenu = { label: string; icon: Component; children: Item[] };
const modifier = /Mac/.test(navigator.platform) ? "⌘" : "Ctrl+";
const groups = computed(() => {
  const row = props.entry;
  const groups: (Item | Submenu)[][] = [
    [{ label: "刷新", icon: RefreshCw, command: "refresh" }],
    [
      { label: "上传", icon: Upload, children: [
        { label: "文件", icon: Upload, command: "upload" },
        { label: "文件夹", icon: FolderUp, command: "uploadDir" },
      ] },
      { label: "新建", icon: FilePlus, children: [
        { label: "文件", icon: FilePlus, command: "createFile" },
        { label: "文件夹", icon: FolderPlus, command: "mkdir" },
      ] },
    ],
  ];
  const files: Item[] = [];
  if (row) files.push({ label: "下载", icon: Download, command: "download" });
  files.push({ label: "复制路径", icon: Copy, command: "copyPath" });
  if (row) files.push(
    { label: "复制", icon: CopyPlus, command: "copy", shortcut: modifier + "C", disabled: row.isSymlink },
    { label: "剪切", icon: Scissors, command: "cut", shortcut: modifier + "X" },
  );
  files.push({ label: "粘贴", icon: ClipboardPaste, command: "paste", shortcut: modifier + "V", disabled: !props.canPaste });
  groups.push(files);
  const extra: Submenu[] = [];
  if (props.terminal) extra.push({ label: "终端", icon: SquareTerminal, children: [
    { label: "填入路径", icon: TextCursorInput, command: "fillPath" },
    { label: "填入切换目录命令", icon: FolderInput, command: "fillCd" },
  ] });
  if (row) extra.push({ label: "其他", icon: EllipsisVertical, children: [
    { label: "重命名", icon: Pencil, command: "rename", shortcut: "F2" },
    { label: "复制文件名", icon: Copy, command: "copyName" },
    { label: "修改权限", icon: LockKeyhole, command: "chmod", disabled: row.isSymlink },
    { label: "压缩", icon: FileArchive, command: "compress", disabled: row.isSymlink },
    { label: "下载到桌面", icon: MonitorDown, command: "desktop" },
  ] });
  if (extra.length) groups.push(extra);
  if (row) groups.push([{ label: "删除", icon: Trash2, command: "remove", shortcut: "Delete" }]);
  return groups;
});
function handleKey(event: KeyboardEvent) {
  const command = fileShortcut(event);
  if (!command) return;
  event.stopPropagation();
  event.preventDefault();
  const item = groups.value.flatMap(group => group.flatMap(i => "children" in i ? i.children : [i])).find(i => i.command === command);
  if (item && !item.disabled) emit("command", command);
}
</script>

<template>
  <DropdownMenu :open="true" @update:open="!$event && emit('close')">
    <DropdownMenuContent :reference="anchor" aria-label="文件操作" side="right" align="start" :side-offset="1"
      :collision-padding="8" class="w-48" @close-auto-focus.prevent @contextmenu.prevent
      @keydown.capture="handleKey" @escape-key-down="emit('escape')">
      <template v-for="(group, index) in groups" :key="index">
        <DropdownMenuSeparator v-if="index" />
        <template v-for="item in group" :key="item.label">
          <DropdownMenuSub v-if="'children' in item">
            <DropdownMenuSubTrigger class="gap-2 px-2 py-1.5 text-[13px]" :aria-label="item.label">
              <component :is="item.icon" />{{ item.label }}
            </DropdownMenuSubTrigger>
            <DropdownMenuPortal>
              <DropdownMenuSubContent class="w-44 overflow-y-auto" :collision-padding="8" :aria-label="item.label" @contextmenu.prevent @keydown.capture="handleKey">
                <DropdownMenuItem v-for="child in item.children" :key="child.command" :aria-label="child.label"
                  :disabled="child.disabled" class="gap-2 px-2 py-1.5 text-[13px]" @select="emit('command', child.command)">
                  <component :is="child.icon" />{{ child.label }}
                  <span v-if="child.shortcut" aria-hidden="true" class="ml-auto text-xs text-muted-foreground">{{ child.shortcut }}</span>
                </DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuPortal>
          </DropdownMenuSub>
          <DropdownMenuItem v-else :aria-label="item.label" :variant="item.command === 'remove' ? 'destructive' : 'default'"
            :disabled="item.disabled" class="gap-2 px-2 py-1.5 text-[13px]" @select="emit('command', item.command)">
            <component :is="item.icon" />{{ item.label }}
            <span v-if="item.shortcut" aria-hidden="true" class="ml-auto text-xs opacity-60">{{ item.shortcut }}</span>
          </DropdownMenuItem>
        </template>
      </template>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
