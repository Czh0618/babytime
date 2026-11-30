<script setup lang="ts">
import { reactive, ref } from "vue";
import { Mic } from "@lucide/vue";
import { localDate } from "../domain/date";
import { validateProfile } from "../domain/profile";
import type { BabyProfile } from "../types";

/**
 * 还没填生日的设备（新家庭第一次打开）先看欢迎与宝宝资料；
 * 已有资料时只剩语音引导。
 */
const props = defineProps<{ baby: BabyProfile; busy?: boolean }>();
const emit = defineEmits<{
  voice: [];
  demo: [];
  dismiss: [];
  sync: [];
  profile: [baby: BabyProfile];
}>();

const today = localDate();
const draft = reactive({ name: props.baby.name, birthDate: "" });
const error = ref("");

function saveProfile() {
  const baby = {
    ...props.baby,
    name: draft.name.trim(),
    birthDate: draft.birthDate,
  };
  error.value = validateProfile(baby, today) ?? "";
  if (!error.value) emit("profile", baby);
}
</script>

<template>
  <section
    v-if="!baby.birthDate"
    class="first-run first-run-guide"
    aria-labelledby="first-run-heading"
  >
    <p class="eyebrow">欢迎</p>
    <h2 id="first-run-heading">给新手爸妈的照护与成长记录本</h2>
    <ul class="first-run-points">
      <li>
        喂奶、睡眠、尿布、体温用药，说一句或点一下就记下；填了生日，会按国家免疫规划和儿保规范排出疫苗与体检日程。
      </li>
      <li>
        不用注册。记录默认只保存在这台设备的浏览器里；清理浏览器数据或换手机前，记得先在「我的」页导出备份。
      </li>
      <li>只帮你记录和整理，不做诊断；宝宝的健康问题以医生为准。</li>
    </ul>
    <form class="first-run-form" @submit.prevent="saveProfile">
      <div class="two-fields">
        <label class="field"
          ><span>宝宝昵称</span
          ><input v-model="draft.name" maxlength="30" required
        /></label>
        <label class="field"
          ><span>出生日期</span
          ><input v-model="draft.birthDate" type="date" :max="today" required
        /></label>
      </div>
      <p v-if="error" class="form-error" role="alert">{{ error }}</p>
      <div class="first-run-actions">
        <button class="button button-primary" type="submit" :disabled="busy">
          开始记录
        </button>
        <button
          class="button button-secondary"
          type="button"
          :disabled="busy"
          @click="emit('demo')"
        >
          先看看示例
        </button>
      </div>
    </form>
    <div class="first-run-more">
      <button class="first-run-dismiss" type="button" @click="emit('dismiss')">
        先不填，直接开始
      </button>
      <button class="first-run-dismiss" type="button" @click="emit('sync')">
        家人已在用？填家庭密钥
      </button>
    </div>
    <p class="first-run-note">
      已有家人开启多设备同步时，填入家庭密钥后宝宝资料会同步过来，不用在这里重填。数据存在哪、谁能看到，见<a
        href="#family"
        >「我的」页的数据与隐私</a
      >。
    </p>
  </section>
  <section
    v-else
    class="first-run first-run-guide"
    aria-labelledby="first-run-heading"
  >
    <p class="eyebrow">开始用</p>
    <h2 id="first-run-heading">先说一句，比打字快</h2>
    <p class="first-run-copy">
      像“下午三点喂了九十毫升奶，四点换了尿布”这样说一句，会整理成几条草稿，由你确认后保存。
    </p>
    <div class="first-run-actions">
      <button class="button button-primary" type="button" @click="emit('voice')">
        <Mic :size="16" aria-hidden="true" />说一句
      </button>
      <button class="button button-secondary" type="button" @click="emit('demo')">
        先看看示例
      </button>
    </div>
    <button class="first-run-dismiss" type="button" @click="emit('dismiss')">
      不用引导，我自己记
    </button>
    <p class="first-run-note">示例随时可以加载或清除，不会混进你的真实记录。</p>
  </section>
</template>

<style scoped>
.first-run {
  display: grid;
  gap: 10px;
  padding: 20px 18px;
  border-radius: var(--radius);
  background: var(--tint);
}
.first-run h2 {
  margin: 0;
  font-size: 19px;
  font-weight: 500;
}
.first-run-copy,
.first-run-note,
.first-run-points {
  margin: 0;
  color: var(--muted);
  font-size: 13px;
  line-height: 1.7;
}
.first-run-points {
  display: grid;
  gap: 6px;
  padding-left: 18px;
}
.first-run-form {
  display: grid;
  gap: 12px;
  margin-top: 4px;
}
.first-run-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 2px;
}
.first-run-actions .button {
  flex: 1 1 auto;
  min-width: 118px;
}
.first-run-more {
  display: flex;
  flex-wrap: wrap;
  column-gap: 18px;
}
.first-run-dismiss {
  justify-self: start;
  min-height: 44px;
  padding: 6px 0;
  border: 0;
  background: transparent;
  color: var(--muted);
  font-size: var(--font-xs);
  text-decoration: underline;
  cursor: pointer;
}
.first-run-note {
  font-size: 12px;
}
</style>
