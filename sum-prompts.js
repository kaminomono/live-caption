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

// ---------- 直播類型(v1.26.0,與 FWhisperGUI 相同) ----------
// 依標題的關鍵字判斷:ASMR → 歌回 → 遊戲 → 雜談(標題同時有好幾種時前面的優先,例:「歌枠&雑談」= 歌回);
// 遊戲名詞檔的遊戲名稱 / 關鍵字、平台的遊戲分類也算遊戲;都沒有時讓 AI 看幾段字幕決定
const SUM_TYPES = { chat: '雜談', song: '歌回', game: '遊戲', asmr: 'ASMR / 哄睡' };
const SUM_TYPE_ORDER = ['asmr', 'song', 'game', 'chat'];
const SUM_TYPE_KW = {
  asmr: ['asmr', '囁き', 'ささやき', '耳かき', '添い寝', '寝かしつけ', '睡眠導入', '哄睡', '助眠', 'バイノーラル', 'binaural'],
  song: ['歌枠', '歌回', 'うたわく', '歌配信', '歌謡', 'カラオケ', 'karaoke', 'singing', '弾き語り', '歌唱', '唱歌'],
  game: ['ゲーム', '実況', 'プレイ', '初見', '攻略', '耐久', 'game', 'gaming', '遊戲', '遊玩'],
  chat: ['雑談', '雜談', '朝活', 'マシュマロ', '棉花糖', '質問', '凸待ち', 'freetalk']
};
const SUM_TYPE_NOTES = {
  chat: '這是雜談直播:著重在聊了哪些話題、棉花糖 / 留言問答的問題與回答、有趣的發言與名言、近況與告知事項。',
  game: '這是遊戲實況{game}:著重在遊戲進度(到了哪裡、打倒了什麼、拿到什麼)、卡關與重試、劇情與角色帶來的反應、和聊天室的互動;'
    + '驚呼聲(うわ、やばい之類)只在對應到具體事件時提到。遊戲裡的角色、地名、道具等專有名詞,有提供譯名的一律用譯名。',
  song: '這是歌回:唱歌的部分不要摘要或翻譯歌詞,每一首歌各自一個段落,標題寫成「♪ 曲名 / 原唱」(不知道原唱就只寫曲名;'
    + '辨識字幕常把歌詞聽錯,依聽得出來的歌詞片段與前後的 MC 判斷曲名),內容寫唱之前或之後聊到的事(選曲理由、感想);'
    + 'MC(聊天)的部分照一般方式整理。',
  asmr: '這是 ASMR / 哄睡直播:雜談常常斷斷續續、穿插在 ASMR 之間,請把散落在各處的雜談都收進來,不要只看開頭和結尾;'
    + '同一個話題分散在好幾處時合併成一段,並註明大約的時間。ASMR 本身(耳かき、囁き、環境音等)簡短帶過,寫出做了哪些內容即可。'
    + '零碎的短句、一直重複的句子多半是辨識錯誤,不要當成重點。'
};
const SUM_SONG_NOTE = 'songs:這段字幕裡唱的每一首歌(開始、結束時間,曲名,原唱;不知道原唱就空白;沒有唱歌就空陣列)。';
const SUM_SONG_FORMAT = '只輸出 JSON,格式:\n{"songs":[{"start":"0:12:34","end":"0:16:20","title":"曲名","artist":"原唱"}],"sections":[{"start":"0:12:34","title":"…","content":"…"}]}';
// 比對用正規化:NFKC、小寫、去空白(與背景的 gNorm 相同)
const sumNorm = s => String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
// 名稱或關鍵字比對到最長的遊戲(2 字以上)
function sumGameFind(games, text) {
  const t = sumNorm(text);
  let best = null, bl = 0;
  if (!t) return null;
  for (const g of games || []) for (const w of [g.name, ...(g.kws || [])]) {
    const x = sumNorm(w);
    if (x.length >= 2 && t.includes(x) && x.length > bl) { best = g; bl = x.length; }
  }
  return best;
}
const sumGameByName = (games, name) => (games || []).find(g => sumNorm(g.name) === sumNorm(name)) || sumGameFind(games, name);
// 標題 / 遊戲分類 → { type, game };判斷不出來 type 是空字串
function sumDetectType(title, games, cat) {
  const t = sumNorm(title), g = sumGameFind(games, cat) || sumGameFind(games, title);
  for (const k of SUM_TYPE_ORDER) {
    if (k === 'game' && g) return { type: 'game', game: g.name };
    if (SUM_TYPE_KW[k].some(w => t.includes(sumNorm(w)))) return { type: k, game: k === 'game' && cat ? cat : '' };
  }
  // 標題沒有關鍵字、但平台有遊戲分類(不是雜談類的分類)
  if (cat && !/just chatting|chatting|雑談|雜談|asmr|music|音楽|歌/i.test(cat)) return { type: 'game', game: cat };
  return { type: '', game: '' };
}
const SUM_TYPE_PROMPT = '你是直播類型判斷助手。依標題與字幕節錄判斷這場直播的類型:\n'
  + '- chat:雜談、聊天、棉花糖問答\n- song:歌回(主要在唱歌)\n- game:遊戲實況\n- asmr:ASMR、哄睡、助眠\n'
  + 'game 是遊戲名稱(用官方名稱;不是遊戲實況或看不出來就空白)。\n只輸出 JSON:{"type":"chat","game":""}';
// 遊戲名詞候選(AI 掃字幕):{game}、{lang}
const SUM_GAME_SCAN = '你是遊戲名詞助手。下面是「{game}」遊戲實況的語音辨識字幕(可能有同音字、名詞聽錯)。\n'
  + '列出字幕裡出現的這款遊戲的專有名詞:角色、敵人、地名、道具、技能、系統用語等。\n'
  + '- src:正確的原文寫法(遊戲裡的官方寫法)\n- tr:常用的{lang}譯名(官方譯名優先;沒有就用玩家常用的譯法)\n'
  + '- type:角色 / 地名 / 道具 / 技能 / 用語 / 其他\n- heard:字幕裡出現、跟 src 不同的聽錯寫法(沒有就空陣列)\n'
  + '只列字幕裡真的有出現的、確定屬於這款遊戲的名詞;一般日常用語、主播或聊天室的名字不要列;不確定的不要列。\n'
  + '只輸出 JSON:{"items":[{"src":"…","tr":"…","type":"角色","heard":[]}]}';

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
  // v1.26.0:直播類型的重點、這段出現的專有名詞譯名(遊戲名詞、術語表)
  if (kind !== 'condense' && SUM_TYPE_NOTES[o.type]) s += '\n\n直播類型:' + SUM_TYPE_NOTES[o.type].replace('{game}', o.game ? `「${o.game}」` : '');
  if (o.gloss && o.gloss.length) s += '\n\n專有名詞的譯名(字幕裡出現這些原文時,用右邊的譯名):\n' + o.gloss.map(([a, b]) => `- ${a} => ${b}`).join('\n');
  if (kind !== 'condense' && String(o.extra || '').trim()) s += '\n\n補充要求:\n' + String(o.extra).trim();
  if (kind === 'map' && o.type === 'song') return s + '\n\n' + SUM_SONG_NOTE + '\n' + SUM_SONG_FORMAT;
  return s + '\n\n' + SUM_FORMAT[kind];
}
