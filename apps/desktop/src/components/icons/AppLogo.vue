<script setup lang="ts">
import { webPath } from "@/lib/common/webPath";
const logoSrc = webPath("/logo.png");
</script>

<template>
  <img :src="logoSrc" alt="MilierX" />
</template>
