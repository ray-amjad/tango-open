import fs from 'node:fs'
// known.sh runs it: adds JLPT N5/N4 (lib/n5.csv, lib/n4.csv) and the grammar below to lib/known.json, and drops them from
// lib/targets.json.
// The word lists have no particles or endings, so with few cards yet every が and です would count as an unknown word.
// kuromoji's dictionary forms; nothing here that an N5 course doesn't teach.
const GRAMMAR = `は が を に で と も の へ や か ね よ な わ さ から まで より だけ しか ほど など くらい ぐらい って て ば ので のに し たり ながら でも じゃ
  けど けれど けれども だ です ます た ない ん う よう たい らしい そう れる られる せる させる ちゃう とく てる いる ある する なる くる いく みる しまう おく
  くれる もらう くださる あげる できる こと もの ところ とき ほう はず つもり お ご さん たち 人 これ それ あれ どれ ここ そこ あそこ どこ この その あの どの
  こう そう ああ どう こんな そんな あんな どんな なに 何 いい もう まだ という ありがとう ござる いらっしゃる
  円 分 時 日 月 年 回 本 枚 個 屋`.split(/\s+/)
const here = (f) => new URL(f, import.meta.url)
const known = new Set(JSON.parse(fs.readFileSync(here('known.json'), 'utf8')))
const targets = JSON.parse(fs.readFileSync(here('targets.json'), 'utf8'))
const add = (w) => { if (w) { known.add(w); delete targets[w] } }
for (const f of ['n5.csv', 'n4.csv']) {
  for (const l of fs.readFileSync(here(f), 'utf8').split('\n').slice(1)) {
    const [expression, reading] = l.split(',')
    if (!expression) continue
    for (const x of expression.split(/[;、]/)) add(x.trim())
    if (reading) known.add(reading.trim())
  }
}
GRAMMAR.forEach(add)
fs.writeFileSync(here('known.json'), JSON.stringify([...known]))
fs.writeFileSync(here('targets.json'), JSON.stringify(targets))
console.log(`with JLPT N5/N4 and basic grammar: ${known.size} known, ${Object.keys(targets).length} targets`)
