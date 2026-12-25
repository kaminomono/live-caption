// 修正字典編輯器:格式轉換與規則檢查
const { load, eq, ok } = require('./util');
const D = load(['dict-editor.js'], 'DictEditor')._test;
const text = 'えぺ => APEX\n+APEX\nre:(\\d+)点 => $1分\n# 備註\nぺこ|ぺこーら => ぺこら\n+宝鐘マリン\n';
const rows = D.parseRows(text);
eq(rows.map(r => [r.kind, r.wrong, r.right, r.hot, r.note]), [['替換', 'えぺ', 'APEX', true, ''], ['正規式', '(\\d+)点', '$1分', false, ''], ['替換', 'ぺこ|ぺこーら', 'ぺこら', false, '備註'], ['熱詞', '', '宝鐘マリン', true, '']]);
eq(D.parseRows(D.rowsToText(rows)), rows, '存檔再讀回');
const terms = 'A => 甲 #註\n[頻道 YouTube|兎田|@pekora]\nB => 乙\n[全部]\n';
eq(D.parseTerms(D.termsToText(D.parseTerms(terms), D.parseSecs(terms))), D.parseTerms(terms), '術語表存檔再讀回');
const games = '[遊戲 ELDEN RING|エルデン]\n褪せ人 => 褪色者 #主角\n';
eq(D.parseGames(D.gamesToText(D.parseGames(games))), D.parseGames(games), '遊戲名詞存檔再讀回');
const msg = (r, all = [r], i = 0) => { const c = D.check(r, all, i, D.dupMap(all)); return [...c.err, ...c.warn].join('|'); };
const R = (kind, wrong, right) => ({ kind, wrong, right, note: '' });
ok(/匹配空字串/.test(msg(R('正規式', 'a*', 'b'))) && /相同/.test(msg(R('替換', 'a|b', 'b'))) && /請填寫熱詞/.test(msg(R('熱詞', '', ''))), '錯誤規則');
ok(/與第 1 條重複/.test(msg(R('替換', 'x|y', 'z'), [R('替換', 'y', 'q'), R('替換', 'x|y', 'z')], 1)), '重複規則');
// 有沒有用對照表,結果要一樣
let seed = 7; const rnd = n => (seed = seed * 48271 % 2147483647) % n, W = ['', 'a', 'bb', 'cc|bb', 'dd', 'a|a', 'x=>y', '(', 'ee|'];
for (let z = 0; z < 1500; z++) {
  const a = [...Array(rnd(9) + 1)].map(() => R(['替換', '正規式', '熱詞', '無效'][rnd(4)], W[rnd(9)], W[rnd(9)])), d = D.dupMap(a);
  a.forEach((x, i) => eq(D.check(x, a, i, d), D.check(x, a, i)));
}
