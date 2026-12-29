<script setup lang="ts">
import { computed } from 'vue'
import { useData, withBase } from 'vitepress'
import { DOC_SPONSORS, SPONSORS_PAGE_URL } from './sponsors'

const { lang } = useData()
const isZh = computed(() => lang.value.startsWith('zh'))
</script>

<template>
  <aside class="opencli-aside-sponsors" :aria-label="isZh ? '赞助商' : 'Sponsors'">
    <div class="opencli-aside-head">
      <span class="opencli-aside-label">{{ isZh ? '赞助商' : 'Sponsors' }}</span>
      <a class="opencli-aside-cta" :href="SPONSORS_PAGE_URL">
        {{ isZh ? '成为赞助商' : 'Sponsor' }}
      </a>
    </div>
    <div class="opencli-aside-list">
      <a
        v-for="sp in DOC_SPONSORS"
        :key="sp.id"
        :href="isZh ? sp.urlZh : sp.urlEn"
        target="_blank"
        rel="sponsored noopener noreferrer"
        class="opencli-aside-card"
        :title="`${sp.name} — ${isZh ? sp.shortZh : sp.shortEn}`"
      >
        <div :class="['opencli-aside-brand', `is-${sp.logoStyle}`]">
          <img
            :src="withBase(sp.logoDark)"
            :alt="sp.name"
            loading="lazy"
            class="opencli-sp-logo sp-logo-dark"
          />
          <img
            :src="withBase(sp.logoLight)"
            :alt="sp.name"
            loading="lazy"
            class="opencli-sp-logo sp-logo-light"
          />
          <span v-if="sp.logoStyle === 'icon'" class="opencli-sp-wordmark">{{ sp.name }}</span>
        </div>
        <div class="opencli-aside-desc">{{ isZh ? sp.shortZh : sp.shortEn }}</div>
      </a>
    </div>
  </aside>
</template>
