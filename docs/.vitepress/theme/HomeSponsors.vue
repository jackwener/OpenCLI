<script setup lang="ts">
import { computed } from 'vue'
import { useData, withBase } from 'vitepress'
import { DOC_SPONSORS, SPONSORS_PAGE_URL } from './sponsors'

const { lang } = useData()
const isZh = computed(() => lang.value.startsWith('zh'))
</script>

<template>
  <section class="opencli-home-sponsors" :aria-label="isZh ? '赞助商' : 'Sponsors'">
    <div class="opencli-home-sponsors-inner">
      <div class="opencli-home-sponsors-head">
        <div>
          <span class="opencli-home-sponsors-kicker">
            {{ isZh ? '赞助支持 · Featured Sponsors' : 'Sponsored By' }}
          </span>
          <h2 class="opencli-home-sponsors-title">
            {{ isZh ? '感谢以下赞助商支持 OpenCLI 开源维护' : 'Backed by Developer Infrastructure Sponsors' }}
          </h2>
        </div>
        <a class="opencli-home-sponsors-btn" :href="SPONSORS_PAGE_URL">
          {{ isZh ? '成为赞助商 →' : 'Become a Sponsor →' }}
        </a>
      </div>

      <div class="opencli-home-sponsors-grid">
        <a
          v-for="sp in DOC_SPONSORS"
          :key="sp.id"
          :href="isZh ? sp.urlZh : sp.urlEn"
          target="_blank"
          rel="sponsored noopener noreferrer"
          class="opencli-home-sp-card"
        >
          <div class="opencli-home-sp-top">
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
            <span class="opencli-home-sp-tag">{{ isZh ? '赞助商' : 'Sponsor' }}</span>
          </div>
          <p class="opencli-home-sp-desc">{{ isZh ? sp.shortZh : sp.shortEn }}</p>
          <span class="opencli-home-sp-cat">{{ isZh ? sp.categoryZh : sp.categoryEn }} ↗</span>
        </a>
      </div>
    </div>
  </section>
</template>
