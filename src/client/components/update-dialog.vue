<script setup lang="ts">
import { RefreshCwIcon } from '@lucide/vue'
import { serverOutdated } from '@/client/lib/build-version'
import {
  AlertDialog, AlertDialogAction, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/client/ui/alert-dialog'

// Cannot be dismissed: an outdated page talks to a newer API and its missing chunks fail on the next click.
function reload() {
  location.reload()
}
</script>

<template lang="pug">
AlertDialog(:open="serverOutdated")
  AlertDialogContent(@escape-key-down.prevent)
    AlertDialogHeader
      AlertDialogTitle Only Chat 已更新
      AlertDialogDescription 刷新页面以使用新版本，旧页面的部分功能可能已无法正常使用。
    AlertDialogFooter
      AlertDialogAction(class="min-h-10" @click="reload")
        RefreshCwIcon
        | 立即刷新
</template>
