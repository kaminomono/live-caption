// defaults.js:混合語言判斷、模型與連接埠分配
const { load, eq } = require('./util');
const { LC_DEFAULTS, lcMixed, lcLlamaPlan, lcLlamaOwn, lcLlamaModelName, lcVerCmp, lcEngine, lcApiModelKey, lcAiKey } = load(['defaults.js'], ['LC_DEFAULTS', 'lcMixed', 'lcLlamaPlan', 'lcLlamaOwn', 'lcLlamaModelName', 'lcVerCmp', 'lcEngine', 'lcApiModelKey', 'lcAiKey']);
eq([['1.12.10', '1.12.9'], ['1.2', '1.2.0'], ['1.31.3', '1.32.0'], ['2', '1.99.99'], [undefined, '0']].map(v => lcVerCmp(...v)), [1, 0, -1, 1, 0], '版本比較');
eq([lcEngine('same', { translate: true, engine: 'llama' }), lcEngine('same', { translate: false, engine: 'llama' }), lcEngine('api', { translate: false })], ['llama', 'google', 'api'], '跟翻譯相同');
eq([['openai', 'claude', 'gemini', ''].map(lcApiModelKey), lcAiKey('llama', 'http://a:1//', 'm') === lcAiKey('llama', 'http://a:1', 'm'), lcAiKey('api', 'claude', 'm')], [['apiModelOpenai', 'apiModelClaude', 'apiModelGemini', 'apiModelOpenai'], true, 'api|claude|m'], '模型設定與代號');
for (const [t, base, want] of [['ロゼッタ賣完了，我沒有買到', 'ja', 'zh'], ['ぺこら今天好可愛', 'ja', 'zh'], ['今日は楽しかった', 'ja', ''], ['配信おつかれさまでした', 'ja', ''],
  ['我今天看了ぺこら的直播', 'zh', ''], ['I really like this game ね', 'ja', '?'], ['안녕하세요 여러분 ね', 'ja', 'ko'], ['今天天氣很好', 'zh', '']]) eq(lcMixed(t, base), want, t);
const S = o => ({ ...LC_DEFAULTS, translate: true, engine: 'llama', llamaAutoStart: true, llamaLaunch: 'builtin', llamaModelFile: 'tr.gguf', ...o });
const plan = o => { const p = lcLlamaPlan(S(o)); return [p.use, p.slots.map(s => [s.slot, s.file, s.fns.join(), !!s.auto])]; };
eq(plan({}), [{ tr: 1, seg: 1, fix: 1, recheck: 1, chat: 1, qt: 1 }, [[1, 'tr.gguf', 'tr,chat,qt', true]]], '全部共用');
eq(plan({ llamaStepFile: 'st.gguf', segMode: 'ai', fixMode: 'ai', recheckMode: 'llama', chatLlamaSrc: 'step', qtLlamaSrc: 'file:q.gguf' }),
  [{ tr: 1, seg: 2, fix: 2, recheck: 2, chat: 2, qt: 8 }, [[1, 'tr.gguf', 'tr', true], [2, 'st.gguf', 'seg,fix,recheck,chat', true], [8, 'q.gguf', 'qt', false]]], '分開');
eq(plan({ segFile: 'a.gguf', fixFile: 'b.gguf', recheckFile: 'a.gguf', chatLlamaSrc: 'file:b.gguf' })[0], { tr: 1, seg: 4, fix: 5, recheck: 4, chat: 5, qt: 1 }, '同模型共用');
eq([lcLlamaOwn(S({})), lcLlamaOwn(S({ llamaAutoStart: false })), lcLlamaOwn(S({ llamaLaunch: 'cmd' })), lcLlamaOwn(S({ llamaModelFile: '' }))], [true, false, false, false], '內建啟動判斷');
eq([lcLlamaModelName('a\\b/M-Q4.gguf'), lcLlamaModelName('big-00001-of-00003.gguf')], ['M-Q4', 'big']);
