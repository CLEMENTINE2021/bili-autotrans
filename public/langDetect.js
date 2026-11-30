export const DEFAULT_TARGET_LANG = 'en';

// Shared 23-language registry. `biliLocale` marks languages where Bilibili's web APIs
// support native server-side translation via `x-bili-locale-json` (`always_translate: true`).
export const TARGET_LANGUAGES = [
  { code: 'en', label: '英语 (English)', nativeName: 'English', htmlLang: 'en', intlLocale: 'en', promptName: '英语', allowCjkOutput: false, biliLocale: 'en' },
  { code: 'ja', label: '日语 (日本語)', nativeName: '日本語', htmlLang: 'ja', intlLocale: 'ja', promptName: '日语', allowCjkOutput: true, biliLocale: 'ja' },
  { code: 'ko', label: '韩语 (한국어)', nativeName: '한국어', htmlLang: 'ko', intlLocale: 'ko', promptName: '韩语', allowCjkOutput: false, biliLocale: null },
  { code: 'zh', label: '简体中文', nativeName: '简体中文', htmlLang: 'zh-CN', intlLocale: 'zh-CN', promptName: '中文', allowCjkOutput: true, biliLocale: null },
  { code: 'zh-hant', label: '繁体中文', nativeName: '繁體中文', htmlLang: 'zh-Hant', intlLocale: 'zh-Hant', promptName: '繁体中文', allowCjkOutput: true, biliLocale: null },
  { code: 'fr', label: '法语 (Français)', nativeName: 'Français', htmlLang: 'fr', intlLocale: 'fr', promptName: '法语', allowCjkOutput: false, biliLocale: null },
  { code: 'de', label: '德语 (Deutsch)', nativeName: 'Deutsch', htmlLang: 'de', intlLocale: 'de', promptName: '德语', allowCjkOutput: false, biliLocale: null },
  { code: 'es', label: '西班牙语 (Español)', nativeName: 'Español', htmlLang: 'es', intlLocale: 'es', promptName: '西班牙语', allowCjkOutput: false, biliLocale: 'es' },
  { code: 'ru', label: '俄语 (Русский)', nativeName: 'Русский', htmlLang: 'ru', intlLocale: 'ru', promptName: '俄语', allowCjkOutput: false, biliLocale: null },
  { code: 'pt', label: '葡萄牙语 (Português)', nativeName: 'Português', htmlLang: 'pt', intlLocale: 'pt', promptName: '葡萄牙语', allowCjkOutput: false, biliLocale: 'pt' },
  { code: 'it', label: '意大利语 (Italiano)', nativeName: 'Italiano', htmlLang: 'it', intlLocale: 'it', promptName: '意大利语', allowCjkOutput: false, biliLocale: null },
  { code: 'ar', label: '阿拉伯语 (العربية)', nativeName: 'العربية', htmlLang: 'ar', intlLocale: 'ar', rtl: true, promptName: '阿拉伯语', allowCjkOutput: false, biliLocale: 'ar' },
  { code: 'th', label: '泰语 (ไทย)', nativeName: 'ไทย', htmlLang: 'th', intlLocale: 'th', promptName: '泰语', allowCjkOutput: false, biliLocale: 'th' },
  { code: 'vi', label: '越南语 (Tiếng Việt)', nativeName: 'Tiếng Việt', htmlLang: 'vi', intlLocale: 'vi', promptName: '越南语', allowCjkOutput: false, biliLocale: 'vi' },
  { code: 'id', label: '印尼语 (Indonesia)', nativeName: 'Indonesia', htmlLang: 'id', intlLocale: 'id', promptName: '印尼语', allowCjkOutput: false, biliLocale: 'id' },
  { code: 'ms', label: '马来语 (Melayu)', nativeName: 'Melayu', htmlLang: 'ms', intlLocale: 'ms', promptName: '马来语', allowCjkOutput: false, biliLocale: null },
  { code: 'hi', label: '印地语 (हिन्दी)', nativeName: 'हिन्दी', htmlLang: 'hi', intlLocale: 'hi', promptName: '印地语', allowCjkOutput: false, biliLocale: null },
  { code: 'tr', label: '土耳其语 (Türkçe)', nativeName: 'Türkçe', htmlLang: 'tr', intlLocale: 'tr', promptName: '土耳其语', allowCjkOutput: false, biliLocale: null },
  { code: 'nl', label: '荷兰语 (Nederlands)', nativeName: 'Nederlands', htmlLang: 'nl', intlLocale: 'nl', promptName: '荷兰语', allowCjkOutput: false, biliLocale: null },
  { code: 'pl', label: '波兰语 (Polski)', nativeName: 'Polski', htmlLang: 'pl', intlLocale: 'pl', promptName: '波兰语', allowCjkOutput: false, biliLocale: null },
  { code: 'sv', label: '瑞典语 (Svenska)', nativeName: 'Svenska', htmlLang: 'sv', intlLocale: 'sv', promptName: '瑞典语', allowCjkOutput: false, biliLocale: null },
  { code: 'uk', label: '乌克兰语 (Українська)', nativeName: 'Українська', htmlLang: 'uk', intlLocale: 'uk', promptName: '乌克兰语', allowCjkOutput: false, biliLocale: null },
  { code: 'fil', label: '菲律宾语 (Filipino)', nativeName: 'Filipino', htmlLang: 'fil', intlLocale: 'fil', promptName: '菲律宾语', allowCjkOutput: false, biliLocale: null },
];

export const CJK_RE = /[\u4e00-\u9fff]/;
const KANA_RE = /[\u3040-\u30ff]/g;
const SOURCE_TO_ZH_RE = /[A-Za-z\u00c0-\u024f\u1e00-\u1eff\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff\u0900-\u097f\u0e00-\u0e7f]/;
const SOURCE_NON_ASCII_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff\u0900-\u097f\u0e00-\u0e7f]/;
const SOURCE_ANY_LANG_RE = /[\u4e00-\u9fffA-Za-z\u00c0-\u024f\u1e00-\u1eff\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff\u0900-\u097f\u0e00-\u0e7f]/;
export const TOKEN_SPLIT_RE = /(https?:\/\/[^\s]+|\[[^[\]\n]{1,16}\])/g;
export const EXACT_TOKEN_RE = /^(https?:\/\/[^\s]+|\[[^[\]\n]{1,16}\])$/;

// GB2312 Level-1 Simplified Chinese characters absent from JIS X 0208 (Shift_JIS).
// Used to catch untranslated or half-translated Simplified Chinese in Japanese output
// without false-positively re-translating valid Japanese Kanji (e.g. 時間, 開始, 変数論).
export const NON_JIS_SIMPLIFIED_CHARS =
  '啊哎唉皑蔼爱氨胺肮盎翱袄扒吧疤靶坝罢爸摆败扳颁办绊帮梆绑镑谤饱报鲍辈贝钡狈备惫苯绷甭泵蹦笔毕毙毖币痹闭边编贬变辩辫标膘鳖憋别瘪濒滨宾摈饼拨钵铂脖驳补步财睬踩惭灿苍舱仓沧糙厕侧测层蹭茬查碴搽诧搀掺馋谗缠铲产阐颤场尝长偿肠畅钞巢吵车扯彻澈郴尘沉陈衬撑惩诚骋迟驰齿炽宠踌筹绸瞅橱锄雏滁础储搐处传疮闯创锤纯绰词赐聪囱丛凑蹿篡窜错达瘩傣带贷单郸掸氮惮诞弹挡荡捣岛导德蹬瞪凳邓敌涤翟递缔颠掂滇碘靛垫电惦碉叼刁钓调爹碟谍叠盯钉顶锭订丢东懂动栋侗冻陡犊读赌镀妒锻缎兑队对墩吨顿囤钝掇哆夺垛躲朵跺剁鹅额讹恶饿尔饵洱贰发罚阀珐矾钒烦贩饭仿访纺啡飞诽废费酚纷坟奋份愤粪丰枫锋风疯冯缝讽凤肤辐氟涪抚辅赋复负讣妇缚噶嘎该钙溉赶秆赣冈刚钢纲岗篙糕搞镐搁鸽胳疙阁铬给埂龚宫巩贡钩沟构购够菇咕蛊顾剐关观馆惯贯逛规归龟闺轨诡柜贵刽辊滚锅过氦骇憨韩焊汉夯嚎郝菏阂鹤贺嘿黑哼轰烘鸿红壶唬护沪户哗华划话怀欢环还缓换唤痪焕涣磺谎挥辉毁贿秽烩汇讳诲绘荤浑伙获货祸击圾积饥讥鸡姬绩缉极辑级挤蓟剂济计记际继纪夹荚颊贾钾驾歼监坚笺间艰缄茧检碱硷拣捡简俭减槛鉴贱见键舰剑饯渐溅涧浆桨奖讲酱胶浇骄娇搅铰矫侥饺缴绞轿较揭秸阶节洁结诫紧锦仅谨进靳烬劲荆鲸惊经颈镜痉竞净揪纠驹举锯俱剧鹃绢撅觉诀绝钧军骏咖卡开凯砍炕烤坷棵磕颗壳渴课啃垦恳抠库裤垮挎块筷侩宽矿眶旷亏盔岿窥馈溃捆扩阔垃蜡腊啦赖蓝栏拦篮阑兰澜谰揽览懒缆烂滥捞劳佬涝乐镭垒类棱篱离鲤荔丽厉砾历傈沥俩联莲连镰涟帘敛脸链炼练两辆晾谅疗辽撂镣猎磷临邻鳞赁拎龄铃灵岭领另馏刘龙聋咙笼垄拢陇娄搂篓卢颅庐掳卤虏鲁赂潞录陆驴吕铝侣缕虑氯滤绿峦挛孪滦抡轮伦仑沦纶论萝罗逻锣箩骡骆络妈玛码蚂马骂吗买卖迈瞒馒满谩锚铆贸么玫酶霉镁每门闷们锰眯醚谜觅幂绵缅瞄庙灭抿悯闽鸣铭谬摹蘑谋亩哪呐钠纳氖奶难囊挠脑恼闹淖呢馁妮拟你腻蔫撵酿鸟聂孽啮镊镍您柠狞宁拧泞扭钮纽脓浓农疟挪诺鸥呕沤啪趴帕盘盼乓庞耪刨跑呸赔喷砰抨鹏碰坯毗啤骗飘撇拼频贫乒评泼颇扑铺莆谱柒沏歧脐齐骑岂启讫掐牵扦钎铅迁签谦钱钳谴堑枪呛墙蔷强抢锹桥瞧乔侨撬翘俏窍钦亲轻氢倾擎氰顷请庆琼穷趋驱龋颧权醛劝炔瘸鹊榷确瓤嚷让饶扰绕热韧认纫扔荣绒软锐闰润萨鳃赛叁伞嗓丧搔骚扫涩杀纱傻啥煞筛删闪陕赡缮墒伤赏晌捎烧绍赊摄慑涉设砷绅审婶肾渗绳胜圣师狮诗时蚀实识驶势适释饰视试瘦兽输书赎术树竖耍摔甩帅拴谁顺说硕烁丝饲耸怂颂讼诵擞苏僳诉肃虽绥岁孙损缩琐锁塌她獭挞蹋酞态坍摊贪瘫滩坛谭谈碳叹汤搪膛倘躺趟烫绦讨腾誊踢锑题惕屉舔贴铁厅烃酮铜彤捅统偷头秃图涂团颓蜕吞拖鸵驮驼椭挖洼袜顽烷晚惋韦违桅围为潍维苇伟伪纬喂谓卫闻纹稳问嗡挝蜗涡窝卧呜钨乌污诬芜吴捂坞雾务误硒矽嘻锡牺烯袭习媳铣戏细虾辖吓锨鲜纤贤衔闲显险现县馅羡宪线厢镶乡详响项萧嚣销晓啸协胁谐泻谢锌衅兴邢汹锈绣须许酗绪续轩悬选癣绚勋询寻驯汛训讯逊压鸦鸭丫蚜哑亚讶阉盐严颜阎艳厌砚唁焰谚验鸯杨扬疡阳氧养样摇尧窑谣舀药爷页业铱颐遗仪胰蚁艺亿忆义诣议谊译异绎荫阴银饮隐樱婴鹰应缨莹萤营荧蝇赢颖哟拥佣臃痈恿优忧邮铀诱榆舆俞鱼渔娱屿语喻狱预驭鸳辕园员圆缘远约跃钥阅郧匀陨运蕴酝晕砸杂灾载咱攒暂赞赃脏凿枣皂灶责择则泽贼增赠喳轧铡闸眨栅榨诈斋债毡詹盏斩辗崭蘸栈战绽漳张涨帐账胀赵蛰辙锗这贞针侦诊镇阵挣睁狰怔帧郑证吱织职执值侄纸挚掷帜质盅钟终种肿众诌轴皱骤诸诛烛拄瞩蛀贮铸驻拽专砖转赚桩妆锥赘坠缀谆桌茁浊兹资淄籽渍鬃综总纵邹揍诅组钻';

const NON_JIS_SC_SET = new Set(NON_JIS_SIMPLIFIED_CHARS);
const ZH_ONLY_GRAMMAR_RE = /[我的了是不在有也就都要把被给吗呢吧呀哇嘛哦呵嗯哈咱俺咋啥]/;

export function resolveTargetLanguage(code) {
  const key = String(code || '').trim().toLowerCase();
  return TARGET_LANGUAGES.find((item) => item.code === key) || TARGET_LANGUAGES[0];
}

const TRACK_LANGUAGE_EXACT_MAP = {
  zh: ['zh-cn', 'zh-hans', 'zh'],
  'zh-hant': ['zh-hant', 'zh-hk', 'zh-tw', 'zh-mo'],
  ja: ['ja', 'ja-jp', 'jp'],
  ko: ['ko', 'ko-kr', 'kr'],
  id: ['id', 'id-id', 'in'],
  fil: ['fil', 'fil-ph', 'tl', 'tl-ph'],
};

/**
 * Scores how well a Bilibili subtitle track (`lan`, `isAi`) matches a site language code.
 * Returns 0 when the track is for a different language.
 */
export function scoreSubtitleTrackMatch(track, siteLang) {
  const rawLan = String(track?.lan || '').trim().toLowerCase();
  const target = String(siteLang || '').trim().toLowerCase();
  if (!rawLan || !target) return 0;

  const isAi = Boolean(track?.isAi || Number(track?.aiType) === 1 || /^ai-/i.test(rawLan));
  const baseLan = rawLan.replace(/^ai-/, '');
  let matched = false;
  let exact = false;

  const exactList = TRACK_LANGUAGE_EXACT_MAP[target];
  if (exactList) {
    exact = exactList.includes(baseLan);
    matched = exact || (target === 'zh-hant' && baseLan.startsWith('zh-hant')) || (target === 'zh' && baseLan.startsWith('zh-hans'));
  } else {
    exact = baseLan === target;
    matched = exact || baseLan.startsWith(`${target}-`);
  }

  if (!matched) return 0;
  if (!isAi) return exact ? 220 : 210;
  return exact ? 190 : 180;
}

export function doesSubtitleTrackMatchLang(trackOrLan, siteLang) {
  const track = typeof trackOrLan === 'string' ? { lan: trackOrLan } : trackOrLan;
  return scoreSubtitleTrackMatch(track, siteLang) > 0;
}

export function buildBiliLocaleJson(code) {
  if (!String(code || '').trim()) return '';
  const lang = resolveTargetLanguage(code);
  if (!lang.biliLocale) return '';
  return JSON.stringify({
    c_locale: { language: lang.biliLocale },
    always_translate: true,
  });
}

/**
 * Builds the Bilibili origin video URL matching the active site language.
 * Uses Bilibili international localized routes (`/<locale>/video/...`) when supported,
 * falls back to `/en/video/...` for other non-Chinese languages, and keeps `/video/...` for Chinese.
 */
export function buildBilibiliVideoUrl(
  bvid,
  { aid = 0, page = 1, siteLang = DEFAULT_TARGET_LANG } = {}
) {
  const idPart = String(bvid || '').trim() || (Number(aid) > 0 ? `av${Number(aid)}` : '');
  if (!idPart) return 'https://www.bilibili.com/';
  const lang = resolveTargetLanguage(siteLang);
  let localePrefix = '';
  if (lang.biliLocale) {
    localePrefix = `/${lang.biliLocale}`;
  } else if (lang.code !== 'zh' && lang.code !== 'zh-hant') {
    localePrefix = '/en';
  }
  const pageNum = Math.max(1, Number.parseInt(String(page || 1), 10) || 1);
  return `https://www.bilibili.com${localePrefix}/video/${idPart}/?p=${pageNum}`;
}

export function getBilibiliUrlLabel(siteLang = DEFAULT_TARGET_LANG, t = null) {
  const lang = resolveTargetLanguage(siteLang);
  if (lang.biliLocale) {
    return typeof t === 'function'
      ? t('player.openBiliIntl', { locale: lang.biliLocale })
      : `在 B 站国际版打开 (/${lang.biliLocale})`;
  }
  if (lang.code !== 'zh' && lang.code !== 'zh-hant') {
    return typeof t === 'function'
      ? t('player.openBiliIntl', { locale: 'en' })
      : '在 B 站国际版打开 (/en)';
  }
  return typeof t === 'function' ? t('player.openBiliOrigin') : '在 B 站原站打开';
}

export function hasChinese(text) {
  return CJK_RE.test(String(text || ''));
}

export function needsTranslation(text, targetLang = DEFAULT_TARGET_LANG, { sourceLang = '' } = {}) {
  const stripped = String(text || '').replace(TOKEN_SPLIT_RE, ' ');
  const lang = resolveTargetLanguage(targetLang);
  if (lang.code === 'zh') {
    return SOURCE_TO_ZH_RE.test(stripped);
  }
  if (lang.code === 'zh-hant') {
    return SOURCE_ANY_LANG_RE.test(stripped);
  }
  const srcRaw = String(sourceLang || '').trim().toLowerCase().replace(/^ai-/, '');
  if (srcRaw && !doesSubtitleTrackMatchLang({ lan: sourceLang }, lang.code)) {
    // Non-CJK subtitle tracks (e.g. en -> fr, es -> en, ru -> ja) contain valid foreign Latin/other
    // text that differs from targetLang even without CJK characters.
    if (!srcRaw.startsWith('zh') && srcRaw !== 'ja' && srcRaw !== 'jp' && srcRaw !== 'ko' && srcRaw !== 'kr') {
      return SOURCE_ANY_LANG_RE.test(stripped);
    }
  }
  return SOURCE_NON_ASCII_RE.test(stripped);
}

/**
 * Checks whether Japanese text returned by Bilibili's server still contains
 * untranslated Simplified Chinese leaks, while leaving valid Japanese Kanji intact.
 */
export function looksLikeChineseLeakForJa(text, originalText = '') {
  const stripped = String(text || '').replace(TOKEN_SPLIT_RE, ' ').trim();
  if (!stripped) return false;

  const hanMatches = stripped.match(/[\u4e00-\u9fff]/g) || [];
  if (hanMatches.length === 0) {
    return /[\uac00-\ud7af]/.test(stripped);
  }

  let scCount = 0;
  for (const ch of stripped) {
    if (NON_JIS_SC_SET.has(ch)) scCount += 1;
  }
  const kanaCount = (stripped.match(KANA_RE) || []).length;

  if (kanaCount === 0 && scCount >= 1) {
    return true;
  }
  if (kanaCount > 0 && (scCount >= 2 || (scCount >= 1 && kanaCount < 4))) {
    return true;
  }
  if (kanaCount === 0 && hanMatches.length >= 2 && ZH_ONLY_GRAMMAR_RE.test(stripped)) {
    return true;
  }
  if (
    kanaCount === 0 &&
    originalText &&
    hanMatches.length >= 5 &&
    stripped === String(originalText).replace(TOKEN_SPLIT_RE, ' ').trim()
  ) {
    return true;
  }
  return false;
}

/**
 * Determines whether a string (optionally already processed by Bilibili's official
 * i18n API) still requires translation by the local Index-Translate-2B model.
 */
export function needsResidualTranslation(
  text,
  targetLang = DEFAULT_TARGET_LANG,
  { officialTranslated = false, originalText = '' } = {}
) {
  const lang = resolveTargetLanguage(targetLang);
  if (!officialTranslated) {
    return needsTranslation(text, lang.code);
  }
  if (lang.code === 'ja') {
    return looksLikeChineseLeakForJa(text, originalText);
  }
  return needsTranslation(text, lang.code);
}
