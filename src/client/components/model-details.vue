<script setup lang="ts">
import { computed } from 'vue'
import { compactTokenCount, modelBadges, modelName, type EnabledModelEntry } from '@/client/lib/ui-models'
import { Badge } from '@/client/ui/badge'
import { Separator } from '@/client/ui/separator'
const props = defineProps<{ entry: EnabledModelEntry }>()
const metadata = computed(() => props.entry.model.metadata)
const reasoning = computed(() => metadata.value.reasoning_options?.flatMap(option => {
  if (option.type === 'effort') return option.values.filter((value): value is NonNullable<typeof value> => value !== null)
  if (option.type === 'toggle') return ['可开关']
  return [`Token 预算 ${option.min ?? '不限'}–${option.max ?? '不限'}`]
}).join('、'))
const number = (value: number | undefined) => value === undefined ? '未声明' : value.toLocaleString()
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 0, maximumSignificantDigits: 4 })
const rate = (value: number | undefined) => value === undefined ? null : usd.format(value)
const cost = computed(() => metadata.value.cost ?? null)
/** The first step up in price, by the smallest context it starts above. */
const longContext = computed(() => {
  const value = cost.value
  if (!value) return null
  const tier = [...(value.tiers ?? [])].sort((a, b) => a.tier.size - b.tier.size)[0]
  if (tier) return { size: tier.tier.size, input: tier.input ?? value.input, output: tier.output ?? value.output }
  const over = value.context_over_200k
  return over ? { size: 200_000, input: over.input ?? value.input, output: over.output ?? value.output } : null
})
</script>

<template>
  <div data-model-details class="flex min-w-0 flex-col gap-3">
    <p class="break-words font-medium">{{ modelName(entry.model) }}</p>
    <Separator />
    <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-xs">
      <dt class="text-muted-foreground">供应商</dt><dd class="break-words text-right">{{ entry.provider.name }}</dd>
      <dt class="text-muted-foreground">模型 ID</dt><dd class="break-all text-right font-mono">{{ entry.model.model_id }}</dd>
    </dl>
    <div v-if="modelBadges(entry.model).length" class="flex flex-wrap gap-1">
      <Badge v-for="badge in modelBadges(entry.model)" :key="badge.key" variant="secondary">{{ badge.label }}</Badge>
    </div>
    <Separator />
    <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-xs">
      <dt class="text-muted-foreground">上下文窗口</dt><dd class="text-right tabular-nums">{{ number(metadata.limit?.context) }}</dd>
      <dt class="text-muted-foreground">最大输出</dt><dd class="text-right tabular-nums">{{ number(metadata.limit?.output) }}</dd>
      <template v-if="reasoning"><dt class="text-muted-foreground">推理选项</dt><dd class="break-words text-right">{{ reasoning }}</dd></template>
    </dl>
    <Separator />
    <dl v-if="cost && cost.input !== undefined && cost.output !== undefined" class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-xs">
      <dt class="text-muted-foreground">输入 / 输出</dt><dd class="text-right tabular-nums">{{ rate(cost.input) }} / {{ rate(cost.output) }}</dd>
      <template v-if="cost.cache_read !== undefined || cost.cache_write !== undefined">
        <dt class="text-muted-foreground">缓存读 / 写</dt><dd class="text-right tabular-nums">{{ rate(cost.cache_read) ?? '—' }} / {{ rate(cost.cache_write) ?? '—' }}</dd>
      </template>
      <template v-if="cost.reasoning !== undefined && cost.reasoning !== cost.output"><dt class="text-muted-foreground">思考</dt><dd class="text-right tabular-nums">{{ rate(cost.reasoning) }}</dd></template>
      <template v-if="longContext">
        <dt class="text-muted-foreground">超过 {{ compactTokenCount(longContext.size) }}</dt><dd class="text-right tabular-nums">{{ rate(longContext.input) ?? '—' }} / {{ rate(longContext.output) ?? '—' }}</dd>
      </template>
      <dd class="col-span-2 text-muted-foreground">每百万 token 美元价，估算参考</dd>
    </dl>
    <p v-else class="text-xs text-muted-foreground">价格：未知</p>
    <p v-if="entry.model.upstream_available === false" class="text-xs text-muted-foreground">供应商已不再提供此模型</p>
  </div>
</template>
