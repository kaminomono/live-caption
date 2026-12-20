// 整理(直播後摘要)的提示詞(v1.23.0 起;v1.24.0 改版):整理頁與設定頁共用
// 依模型大小選預設(小型本機 / 中大型本機 / 雲端),詳細程度決定每段大小與輸出量;
// 進階使用者可在設定頁改寫提示詞(JSON 格式說明由程式另外接在後面,改寫時不用管)
// v1.24.0 結構(使用者選:完整版 / 精簡版都提供):
//   分段整理(map):每段字幕 → 內容時間軸的幾個段落(時段 + 主題 + 內容摘要);整場的時間軸直接由這些段落接起來,不再經過合併重寫
//   整體摘要(overview):依內容時間軸寫結論一段 + 重點條列
//   主題分析與整體觀察(themes,只有完整版):跨整場的主題,每個主題幾段說明;再加幾條整體觀察
//   段落太多放不下時,先把幾段濃縮(condense)再寫整體摘要 / 主題分析(時間軸不受影響)

const SUM_PRESETS = {
  small:  { label: '小型本機模型(10B 以下:Qwen3.5-9B、Gemma 4 E4B / 12B 等)', chunk: { brief: 0, standard: 6000, detailed: 3000 } },
  medium: { label: '中大型本機模型(20B 以上:Gemma 4 26B、Qwen3.5-27B 等)', chunk: { brief: 0, standard: 10000, detailed: 5000 } },
  cloud:  { label: '雲端模型(GPT、Claude、Gemini)', chunk: { brief: 0, standard: 30000, detailed: 12000 } }
};
// 每段字數:0 = 依 context 能放多少就放多少(簡短)。日文直播約每分鐘 150~300 字
const SUM_DETAIL = {
  brief:    { label: '簡短', sections: '2~4', secLen: '1~2 句', overview: '3~5 句', keypoints: '3~5', themes: '2~3 個主題,每個 1 段', obs: '3',
              mapTok: 1200, ovTok: 1500, thTok: 2500 },
  standard: { label: '標準', sections: '3~6', secLen: '2~4 句', overview: '6~10 句', keypoints: '4~7', themes: '3~6 個主題,每個 1~2 段', obs: '3~5',
              mapTok: 2000, ovTok: 2500, thTok: 4000 },
  detailed: { label: '詳細', sections: '4~8', secLen: '3~6 句', overview: '10~15 句,可分 2~3 段', keypoints: '5~10', themes: '4~8 個主題,每個 2~3 段', obs: '4~6',
              mapTok: 3000, ovTok: 3500, thTok: 6000 }
};
const SUM_LAYOUTS = { full: '完整版(整體摘要、內容時間軸、主題分析、整體觀察)', compact: '精簡版(整體摘要、內容時間軸)' };

// 模型名稱 → 參數量(B):Qwen3.5-9B → 9、gemma-4-E4B → 4、gemma-4-26B-A4B → 26;看不出來回傳 0
function sumModelSize(name) {
  const m = String(name || '').match(/(?:^|[^a-z0-9.])e?(\d+(?:\.\d+)?)b(?![a-z])/i);
  return m ? Number(m[1]) : 0;
}
// 自動選預設:雲端 API → cloud;本機 20B 以上 → medium;其他(含看不出大小)→ small
function sumPresetFor(ai, model) {
  if (ai === 'api') return 'cloud';
  return sumModelSize(model) >= 20 ? 'medium' : 'small';
}

const SUM_NOTES = `注意:
- 字幕是語音辨識結果,可能有同音字、人名寫錯、同一個名詞前後寫法不一致;依前後文理解意思,寫出正確的內容。
- 行首有「?」的句子很可能是辨識錯誤或雜訊,不要採用,也不要把裡面的名詞寫進主題或摘要。
- 前後文接不上、突然冒出來的人名或專有名詞可能是辨識錯誤,不要當成事實,也不要拿來當主題。
- 不要加入字幕裡沒有的內容。`;

// 預設提示詞;{} 是替換欄位(見 SUM_FIELDS)。map = 分段整理、overview = 整體摘要、themes = 主題分析與整體觀察
const SUM_TEMPLATES = {
  small: {
    map: `你是直播內容整理助手。下面是一場直播字幕的第 {part}/{total} 段,每行開頭的 [時:分:秒] 是時間。

請把這一段依話題分成 {sections} 個段落(sections),依時間順序列出:
- start:這個段落開始的時間(照抄行首的時間)
- title:主題,15 字以內,要讓人一看就知道在做什麼或聊什麼
- content:{secLen},寫出具體內容:主播做了什麼、聊了什麼、結果如何、主播或觀眾的反應。不要寫「主播聊了很多話題」這種空泛的句子。
段落要涵蓋這一段字幕從頭到尾的內容,不要只寫前面。

${SUM_NOTES}
{names}
全部用{lang}寫。`,
    overview: `下面是一場直播的內容時間軸(依時間順序,每行是一個段落:時段、主題、內容)。請寫整場直播的整體摘要。

- overview:{overview},先用一兩句說明這場直播整體在做什麼,再依時間順序帶到主要的內容與轉折。要涵蓋整場,從開頭到最後都要寫到,不要只寫前半段。
- keypoints:{keypoints} 條重點,每條一句話,寫這場直播最值得知道的事(主要內容、重大消息、最有趣的事)。

注意:
- 同一個人名或名詞前後寫法不一致時,統一用已知專有名詞的寫法,沒有的話用最常出現的寫法。
- 不要加入時間軸裡沒有的內容。
{names}
全部用{lang}寫。`,
    themes: `下面是一場直播的內容時間軸(依時間順序,每行是一個段落:時段、主題、內容)。請做主題分析與整體觀察。

- themes:{themes}。把整場直播反覆出現或最重要的內容歸納成主題(可以跨越不同時段),依重要程度排列:
  title 是主題名稱;time 是這個主題最早出現的時間(照抄時間軸的時間);text 寫這個主題的具體內容與主播的想法,段落之間用 \\n 分隔。
- observations:{obs} 條整體觀察,label 是觀察的面向(例如:互動方式、說話風格、直播氣氛、內容定位),text 一兩句說明。

注意:
- 只根據時間軸的內容歸納,不要加入時間軸裡沒有的內容。
{names}
全部用{lang}寫。`
  },
  medium: {
    map: `你是直播內容整理助手。下面是一場直播字幕的第 {part}/{total} 段,每行開頭的 [時:分:秒] 是時間。

請依話題轉折把這一段分成 {sections} 個段落(sections),依時間順序列出:
- start:這個段落開始的時間(照抄行首的時間)
- title:主題,15 字以內,讓人一看就知道在做什麼或聊什麼
- content:{secLen},讓沒看直播的人也能知道發生了什麼:具體的事情、前因後果、主播的想法與反應、和觀眾的互動;遊戲、作品、人名等專有名詞要寫出來。避免空泛的概括。
段落要涵蓋這一段字幕從頭到尾的內容。

${SUM_NOTES}
{names}
全部用{lang}寫。`,
    overview: `下面是一場直播的內容時間軸(依時間順序,每行是一個段落:時段、主題、內容)。請寫整場直播的整體摘要。

- overview:{overview}。先說明這場直播整體的性質與主軸,再依時間順序帶到主要內容、轉折與氣氛;要涵蓋整場,不要只寫前半段。
- keypoints:{keypoints} 條重點,每條一句話,寫這場直播最值得知道的事(主要內容、重大消息、最有趣或印象深刻的事)。

注意:
- 同一個人名或名詞前後寫法不一致時,統一用已知專有名詞的寫法,沒有的話用最常出現的寫法。
- 不要加入時間軸裡沒有的內容。
{names}
全部用{lang}寫。`,
    themes: `下面是一場直播的內容時間軸(依時間順序,每行是一個段落:時段、主題、內容)。請做主題分析與整體觀察。

- themes:{themes}。把整場直播反覆出現或最重要的內容歸納成主題(可以跨越不同時段),依重要程度排列:
  title 是主題名稱;time 是這個主題最早出現的時間(照抄時間軸的時間);text 寫這個主題的具體內容、主播的看法與態度、和觀眾的互動,段落之間用 \\n 分隔。
- observations:{obs} 條整體觀察,label 是觀察的面向(例如:互動方式、說話風格、價值傾向、直播氣氛、內容定位),text 一兩句說明。

注意:
- 只根據時間軸的內容歸納,不要加入時間軸裡沒有的內容。
{names}
全部用{lang}寫。`
  },
  cloud: {
    map: `你是直播內容整理助手。下面是一場直播字幕的第 {part}/{total} 段,每行開頭的 [時:分:秒] 是時間。

請依話題轉折把這一段分成 {sections} 個段落(sections),寫給沒看直播、想知道內容的觀眾,依時間順序列出:
- start:這個段落開始的時間(照抄行首的時間)
- title:主題,15 字以內,讓人一看就知道在做什麼或聊什麼
- content:{secLen},寫出具體的事情與脈絡(做了什麼、為什麼、結果如何)、主播的想法、情緒與反應、和觀眾的互動、提到的遊戲 / 作品 / 人物等專有名詞;有代表性的發言可以簡短轉述。避免「聊了各種話題」這類空泛的句子。
段落要涵蓋這一段字幕從頭到尾的內容。

${SUM_NOTES}
- 字幕沒有說清楚的地方,可以依前後文合理理解,但不要編造情節。
{names}
全部用{lang}寫。`,
    overview: `下面是一場直播的內容時間軸(依時間順序,每行是一個段落:時段、主題、內容)。請寫整場直播的整體摘要,寫給沒看直播、想知道內容的觀眾。

- overview:{overview}。先說明這場直播整體的性質、主軸與真正的看點,再依時間順序帶到主要內容、轉折與氣氛;要涵蓋整場。
- keypoints:{keypoints} 條重點,每條一句話,寫這場直播最值得知道的事(主要內容、重大消息、最有趣或印象深刻的事),不要只是時間軸主題的重複。

注意:
- 同一個人名或名詞前後寫法不一致時,統一用已知專有名詞的寫法,沒有的話用最常出現的寫法。
- 不要加入時間軸裡沒有的內容。
{names}
全部用{lang}寫。`,
    themes: `下面是一場直播的內容時間軸(依時間順序,每行是一個段落:時段、主題、內容)。請做主題分析與整體觀察,寫給沒看直播、想深入了解內容的觀眾。

- themes:{themes}。把整場直播反覆出現或最重要的內容歸納成主題(可以跨越不同時段),依重要程度排列:
  title 是主題名稱;time 是這個主題最早出現的時間(照抄時間軸的時間);text 寫這個主題的具體內容、主播的看法、態度與背後的脈絡、和觀眾的互動,段落之間用 \\n 分隔。
- observations:{obs} 條整體觀察,label 是觀察的面向(例如:互動結構、語言風格、價值傾向、敘事特色、內容定位),text 一兩句說明。

注意:
- 只根據時間軸的內容歸納,不要加入時間軸裡沒有的內容;涉及事實的部分以主播的說法呈現,不用判斷真偽。
{names}
全部用{lang}寫。`
  }
};
// 段落太多、整體摘要放不下時:先把幾段濃縮(內建,不開放自訂)
const SUM_CONDENSE = `下面是一場直播其中一部分的內容時間軸(依時間順序)。請把這部分濃縮成一段 8~15 句的摘要(summary),
依時間順序寫出主要內容、轉折與主播的反應,保留具體的事情與專有名詞;再列出這部分的 3~6 條重點(keypoints),每條一句話。
不要加入時間軸裡沒有的內容。全部用{lang}寫。`;

// 自訂提示詞可用的替換欄位(設定頁說明用)
const SUM_FIELDS = {
  '{lang}': '輸出語言(例如 繁體中文(台灣用語))',
  '{part}': '第幾段(分段整理)', '{total}': '共幾段(分段整理)',
  '{sections}': '每段要分幾個段落(例如 3~6)', '{secLen}': '每個段落的內容長度(例如 2~4 句)',
  '{overview}': '整體摘要長度(例如 6~10 句)', '{keypoints}': '重點條數',
  '{themes}': '主題數與長度', '{obs}': '整體觀察條數',
  '{names}': '這段真的有出現的已知專有名詞(字典熱詞;沒有時是空白)'
};

// JSON 格式說明:固定接在提示詞後面(自訂提示詞也一樣),整理頁才讀得懂
const SUM_FORMAT = {
  map: '只輸出 JSON,格式:\n{"sections":[{"start":"0:12:34","title":"…","content":"…"}]}',
  overview: '只輸出 JSON,格式:\n{"overview":"第一段\\n第二段…","keypoints":["…","…"]}',
  themes: '只輸出 JSON,格式:\n{"themes":[{"title":"…","time":"0:12:34","text":"第一段\\n第二段…"}],"observations":[{"label":"…","text":"…"}]}',
  condense: '只輸出 JSON,格式:\n{"summary":"…","keypoints":["…"]}'
};

// 組出實際送出的提示詞:自訂(有填)> 預設;再接補充要求與 JSON 格式
// o.custom = { map, overview, themes }(設定頁的自訂提示詞)
function sumBuildPrompt(kind, o) {
  const custom = String((o.custom || {})[kind] || '').trim();
  const tpl = kind === 'condense' ? SUM_CONDENSE : custom || SUM_TEMPLATES[o.preset || 'small'][kind];
  const d = SUM_DETAIL[o.detail] || SUM_DETAIL.standard;
  const vals = {
    '{lang}': o.lang, '{part}': o.part ?? '', '{total}': o.total ?? '',
    '{sections}': d.sections, '{secLen}': d.secLen, '{overview}': d.overview, '{keypoints}': d.keypoints,
    '{themes}': d.themes, '{obs}': d.obs,
    '{names}': o.names && o.names.length ? '- 已知專有名詞(正確寫法):' + o.names.join('、') : ''
  };
  let s = tpl.replace(/\{(lang|part|total|sections|secLen|overview|keypoints|themes|obs|names)\}/g, k => vals[k]);
  s = s.replace(/\n{3,}/g, '\n\n').trim();
  if (kind !== 'condense' && String(o.extra || '').trim()) s += '\n\n補充要求:\n' + String(o.extra).trim();
  return s + '\n\n' + SUM_FORMAT[kind];
}
