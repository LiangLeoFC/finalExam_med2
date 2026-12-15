"use strict";
/* ═══════════════ 数据 ═══════════════ */
// 题库组：[{id, section, name, chapter, chapterName, questions:[{k,t,s,o,a,src,an,note,wrong,my}]}]
// t: single/multiple/judge/fill/essay  src: official/verified/material/ai/ai_unverified/unknown
// an: 题库提供的解析

const BANK_MODULES = {
  focus:{banks:QUIZ_BANKS,storage:"med2_quiz_v1"},
  supplement:{banks:SUPPLEMENTAL_BANKS,storage:"med2_supplement_v1"}
};
const MODULE_KEY = "med2_bank_module";
const studySync = createStudySync({
  focus:BANK_MODULES.focus.storage, supplement:BANK_MODULES.supplement.storage
}, MODULE_KEY, restoreStudy);
let activeModule = "focus", activeBanks, activeChapters, state;
const TYPE_LABEL = {single:"单选", multiple:"多选", judge:"判断", fill:"填空", essay:"简答"};
const SRC_LABEL = {official:["官方答案","fb-src-verified"], verified:["答案已验证","fb-src-verified"],
  ai:["AI推断","fb-src-ai"], ai_unverified:["AI推断·待核对","fb-src-unverified"],
  material:["资料参考答案","fb-src-verified"], unknown:["答案待核对","fb-src-unknown"]};

/* ═══════════════ 状态 ═══════════════ */
const AUTO_ADVANCE_MS = 30_000;
let autoAdvance = null;
function loadBankModule(module){
  activeModule = module;
  activeBanks = BANK_MODULES[module].banks;
  activeChapters = new Map(activeBanks.map(bank=>[bank.chapter, bank.chapterName || bank.chapter]));
  state = {
    mode:"single", chapter:"all", bankIndex:0, scoring:"instant",
    positions:{}, reviewKeys:{}, allOrder:null, records:{}, wrongBook:{}, favs:{}, list:[], pos:0, rounds:{},
    get answers(){ return currentRound().answers; },
    get batchSubmitted(){ return !!currentRound().result; }
  };
  loadState();
  renderBankSelect();
  buildList();
}

function switchBankModule(module){
  if(!Object.hasOwn(BANK_MODULES,module) || module===activeModule) return;
  saveState();
  stopAutoAdvance();
  loadBankModule(module);
  studySync.saveModule(module);
  renderAll();
}

function groupKey(){
  return state.mode==="single" ? "single_"+state.bankIndex : state.mode;
}
function roundKey(){ return groupKey()+"_"+state.scoring; }
function currentRound(){
  const round = state.rounds[roundKey()] ??= {};
  round.answers ??= {};
  round.graded ??= {};
  return round;
}
function saveState(){
  const s = {mode:state.mode, chapter:state.chapter, bankIndex:state.bankIndex, scoring:state.scoring,
    rounds:state.rounds, positions:state.positions, reviewKeys:state.reviewKeys,
    allOrder:state.allOrder, records:state.records,
    wrongBookVersion:2, wrongBook:state.wrongBook, favs:state.favs};
  studySync.saveBank(activeModule, s);
}
function loadState(){
  try{
    const s = studySync.getBank(activeModule);
    if(!s) return;
    if(["single","all","wrong","fav"].includes(s.mode)) state.mode = s.mode;
    if(activeChapters.has(s.chapter)) state.chapter = s.chapter;
    if(["instant","batch"].includes(s.scoring)) state.scoring = s.scoring;
    if(s.positions && typeof s.positions==="object") state.positions = s.positions;
    if(s.reviewKeys && typeof s.reviewKeys==="object") state.reviewKeys = s.reviewKeys;
    if(Array.isArray(s.allOrder)) state.allOrder = s.allOrder;
    if(s.records && typeof s.records==="object") state.records = s.records;
    if(s.wrongBook && typeof s.wrongBook==="object") state.wrongBook = s.wrongBook;
    if(s.favs && typeof s.favs==="object") state.favs = s.favs;
    if(s.rounds) state.rounds = s.rounds;
    else {
      activeBanks.forEach((bank,i)=>bank.questions.forEach(q=>{
        const key = "_ans_"+q.k;
        if(state.positions[key]==null) return;
        const round = state.rounds["single_"+i+"_instant"] ??= {answers:{}, graded:{}};
        round.graded[q.k] = state.positions[key];
        delete state.positions[key];
      }));
    }
    if(s.wrongBookVersion!==2){
      state.wrongBook = Object.fromEntries(Object.entries(state.records)
        .filter(([,record])=>record.t>record.c).map(([key])=>[key,true]));
      delete state.rounds.wrong_batch;
      delete state.rounds.wrong_instant;
    }
    const bi = parseInt(s.bankIndex);
    if(bi>=0 && bi<activeBanks.length) state.bankIndex = bi;
  }catch(e){}
}

/* ═══════════════ 工具 ═══════════════ */
function shuffle(a){
  a = [...a];
  for(let i=a.length-1;i>0;i--){ const j=Math.floor(Math.random()*(i+1)); [a[i],a[j]]=[a[j],a[i]]; }
  return a;
}
function escapeHtml(s){
  return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")
    .replace(/"/g,"&quot;").replace(/'/g,"&#39;");
}
// markdown 图片 ![](url) → <img>，其余转义（同时支持远程 URL 和站内相对路径）
function renderText(t){
  let h = escapeHtml(t||"");
  h = h.replace(/!\[\]\(([^)\s]+)\)/g, '<img class="qimg" loading="lazy" src="$1">');
  return h;
}

/* ═══════════════ 公式渲染（KaTeX，本地 vendor） ═══════════════
   题干/选项/解析里的 $...$ 全部交给 KaTeX。做法是 MutationObserver：
   任何地方 innerHTML 一变，就自动渲染新出现的公式，不用在每个渲染函数里手动调用。
   渲染期间断开观察者，避免自己改 DOM 触发自己造成死循环。 */
const MATH_DELIMS = [
  {left:"$$", right:"$$", display:true},
  {left:"\\[", right:"\\]", display:true},
  {left:"$", right:"$", display:false},
  {left:"\\(", right:"\\)", display:false}
];
const MATH_OPTS = {
  delimiters: MATH_DELIMS,
  throwOnError: false,
  strict: false,
  ignoredTags: ["script","noscript","style","textarea","pre","code","option"]
};
let mathObserver = null;
let mathPaused = false;      // 流式输出期间暂停公式渲染（每来一个字都渲染一遍纯属浪费）
function mathTargets(){
  return ["questionArea","aiMsgs","batchResult"].map(id=>document.getElementById(id)).filter(Boolean);
}
function renderMathIn(el){
  if(!el || typeof window.renderMathInElement !== "function") return;
  if(mathObserver) mathObserver.disconnect();
  try{ window.renderMathInElement(el, MATH_OPTS); }catch(e){ /* 单个公式坏了不能拖垮整页 */ }
  finally{ if(mathObserver) mathTargets().forEach(t=>mathObserver.observe(t,{childList:true,subtree:true})); }
}
function startMath(){
  if(typeof window.renderMathInElement !== "function") return;   // 无 KaTeX 也能跑，只是公式原样显示
  let pending = false;
  mathObserver = new MutationObserver(()=>{
    if(pending || mathPaused) return;
    pending = true;
    requestAnimationFrame(()=>{
      pending = false;
      if(mathPaused) return;
      mathTargets().forEach(renderMathIn);
    });
  });
  mathTargets().forEach(t=>mathObserver.observe(t,{childList:true,subtree:true}));
}
function answerToText(q){
  if(q.a==null) return "未知";
  if(Array.isArray(q.a)) return q.a.map((x,i)=>`第${"一二三四五六七八九"[i]||i+1}空：${x}`).join("　");
  return String(q.a);
}
function findQuestion(qkey){
  for(let bi=0; bi<activeBanks.length; bi++)
    for(let qi=0; qi<activeBanks[bi].questions.length; qi++)
      if(activeBanks[bi].questions[qi].k===qkey) return {bankIdx:bi, qIdx:qi, q:activeBanks[bi].questions[qi]};
  return null;
}
function showToast(msg){
  const t = document.getElementById("toast");
  t.textContent = msg; t.classList.add("show");
  clearTimeout(t._timer);
  t._timer = setTimeout(()=>t.classList.remove("show"), 1800);
}

/* ═══════════════ 列表构建 ═══════════════ */
function buildList(){
  if(state.mode==="single"){
    const bank = activeBanks[state.bankIndex];
    state.list = bank ? bank.questions.map((q,i)=>({bankIdx:state.bankIndex, qIdx:i})) : [];
  }else if(state.mode==="all"){
    const total = activeBanks.reduce((s,b)=>s+b.questions.length,0);
    const round = currentRound();
    round.order ??= state.allOrder;
    if(!round.order || round.order.length!==total){
      const flat=[];
      activeBanks.forEach((b,bi)=>b.questions.forEach((q,qi)=>flat.push({bankIdx:bi,qIdx:qi})));
      round.order = shuffle(flat);
    }
    state.list = round.order;
  }else if(state.mode==="wrong"){
    state.list = Object.keys(state.wrongBook).map(k=>findQuestion(k)).filter(Boolean);
  }else if(state.mode==="fav"){
    state.list = Object.keys(state.favs).map(k=>findQuestion(k)).filter(Boolean);
  }
  if(state.batchSubmitted && currentRound().list) state.list = currentRound().list;
  // 位置恢复
  const posKey = roundKey();
  let pos = state.positions[posKey] ?? state.positions[groupKey()] ?? 0;
  // PostgreSQL may return favorite and wrong-book keys in a different order.
  const savedKey = state.reviewKeys[posKey];
  if(savedKey){
    const index = state.list.findIndex(({bankIdx,qIdx})=>activeBanks[bankIdx]?.questions[qIdx]?.k===savedKey);
    if(index>=0) pos = index;
  }
  if(!Number.isInteger(pos) || pos<0 || pos >= state.list.length) pos = 0;
  state.pos = pos;

}

/* ═══════════════ 渲染：模式栏 ═══════════════ */
function renderChapterFilter(){
  const el = document.getElementById("chapterFilter");
  const chapters = activeChapters.size ? [["all", "全部"], ...activeChapters] : [];
  el.replaceChildren(...chapters.map(([id, label])=>{
    const button = document.createElement("button");
    button.className = "chapter-btn";
    button.classList.toggle("active", state.chapter===id);
    button.setAttribute("aria-pressed", state.chapter===id);
    button.textContent = label;
    button.onclick = ()=>setChapter(id);
    return button;
  }));
  el.style.display = chapters.length ? "" : "none";
  const select = document.getElementById("chapterSelect");
  select.replaceChildren(...chapters.map(([id,label])=>new Option(id==="all" ? "全部章节" : label,id)));
  select.value = state.chapter;
  select.disabled = !chapters.length;
}
function renderBankSelect(){
  const sel = document.getElementById("bankSelect");
  const opts = activeBanks.map((b,i)=>({b,i})).filter(x=> state.chapter==="all" || x.b.chapter===state.chapter);
  sel.disabled = !opts.length;
  sel.replaceChildren(...opts.map(({b,i})=>new Option(
    `${b.section} ${b.name}（${b.questions.length}题）`, String(i), false, i===state.bankIndex
  )));
  if(!opts.length) sel.add(new Option("暂无题库", ""));
  // 若当前 bankIndex 不在筛选结果里，切到第一个
  if(!opts.some(x=>x.i===state.bankIndex) && opts.length){
    state.bankIndex = opts[0].i;
    sel.value = String(state.bankIndex);
  }
}

/* ═══════════════ 渲染：题目 ═══════════════ */
function cur(){
  if(!state.list.length) return null;
  const it = state.list[state.pos];
  return {q: activeBanks[it.bankIdx].questions[it.qIdx], bankIdx: it.bankIdx, qIdx: it.qIdx};
}

function renderQuestion(){
  const af = document.getElementById("askFloat");
  if(af) af.style.display = "none"; // 翻题后旧选区失效
  const area = document.getElementById("questionArea");
  const nav = document.getElementById("navButtons");
  const position = document.getElementById("questionPosition");
  for(const [id,mode] of [["scInstant","instant"],["scBatch","batch"]]){
    const button = document.getElementById(id);
    button.classList.toggle("active", state.scoring===mode);
    button.setAttribute("aria-pressed", state.scoring===mode);
  }
  renderBatchResult();

  const item = cur();
  if(autoAdvance && (!item || item.q.k!==autoAdvance.questionKey || currentRound()!==autoAdvance.round ||
    state.pos>=state.list.length-1)) stopAutoAdvance();
  document.getElementById("btnRestart").disabled = !item;
  nav.hidden = position.hidden = !item;
  if(!item){
    const msg = !activeBanks.length ? "题库待导入" :
                state.mode==="wrong" ? "暂无错题。答错的题会自动收录在这里。" :
                state.mode==="fav" ? "暂无收藏。点题卡右上角的星标即可收藏。" : "选择题库开始练习。";
    area.innerHTML = `<div class="empty-state"><p>${msg}</p></div>`;
    updateSubmitBtn();
    return;
  }
  const q = item.q;
  const bank = activeBanks[item.bankIdx];

  // 元信息行
  const source = q.page ? ` · 资料第 ${q.page} 页 · 原题 ${escapeHtml(q.no)}` : "";
  let meta = `<span class="q-type ${q.t}">${escapeHtml(q.label || TYPE_LABEL[q.t])}</span>
    <span class="q-bankname">${escapeHtml(bank.section)} ${escapeHtml(bank.name)}${source}</span>`;
  if(aiConfigured) meta += `<button class="q-ask" onclick="aiAskCurrent()">问 AI</button>`;
  const favorite = !!state.favs[q.k];
  meta += `<button class="q-fav ${favorite?"on":""}" onclick="toggleFav('${q.k}')" aria-label="收藏本题" aria-pressed="${favorite}">${favorite?"★":"☆"}</button>`;

  let body = `<div class="q-meta">${meta}</div><div class="q-stem">${renderText(q.s)}</div>`;

  // 简答题和无答案的题使用参考答案区。
  if(!canAutoGrade(q)){
    if(q.o) body += optsHtml(q, false);
    body += `<div class="fill-reveal"><button class="btn-outline" onclick="revealFill(null,false)">查看参考信息</button></div>`;
  }
  else if(q.t==="single") body += renderSingle(q, item);
  else if(q.t==="multiple") body += renderMultiple(q, item);
  else if(q.t==="judge") body += renderJudge(q, item);
  else body += renderFill(q, item);

  // 反馈区
  body += `<div class="feedback" id="feedback"></div>`;
  area.innerHTML = body;

  const graded = currentRound().graded[q.k];
  if(state.batchSubmitted){
    renderSavedFeedback(q, state.answers[q.k]);
    startAutoAdvance(q);
  }else if(state.scoring==="instant" && graded!=null){
    renderSavedFeedback(q, graded);
  }else if(state.answers[q.k]!=null){
    const sel = state.answers[q.k];
    if(q.t==="fill" && Array.isArray(sel)){
      document.querySelectorAll(".fill-input").forEach((el,i)=>{ el.value = sel[i] || ""; });
    }else{
      document.querySelectorAll(".opt").forEach(el=>{
        const v = el.getAttribute("data-v");
        setOptionSelected(el, Array.isArray(sel) ? sel.includes(v) : sel===v);
      });
    }
  }

  // 导航状态
  document.getElementById("btnPrev").disabled = state.pos<=0;
  document.getElementById("btnNext").disabled = state.pos>=state.list.length-1;
  document.getElementById("navProgress").textContent = `${state.pos+1} / ${state.list.length}`;
  const progress = document.getElementById("questionProgress");
  progress.max = state.list.length;
  progress.value = state.pos+1;
  updateSubmitBtn();
}

function setOptionSelected(button, selected){
  button.classList.toggle("selected", selected);
  button.setAttribute("aria-pressed", selected);
}

function optsHtml(q, clickable){
  const letters = Object.keys(q.o||{});
  return `<div class="opts">` + letters.map((L)=>{
    const cls = "opt"+(clickable?"":" disabled");
    return `<button type="button" class="${cls}" data-v="${L}" aria-pressed="false" ${clickable?"":"disabled"} onclick="onOptClick('${q.k}','${L}')">
      <span class="opt-letter">${L}</span><span class="opt-text">${renderText(q.o[L])}</span></button>`;
  }).join("") + `</div>`;
}

function renderSingle(q){
  return optsHtml(q, true);
}
function renderJudge(q){
  return `<div class="opts" style="flex-direction:row;gap:14px">
    <button type="button" class="opt judge-opt" data-v="对" aria-pressed="false" style="flex:1" onclick="onOptClick('${q.k}','对')">✓ 对</button>
    <button type="button" class="opt judge-opt" data-v="错" aria-pressed="false" style="flex:1" onclick="onOptClick('${q.k}','错')">✗ 错</button>
  </div>`;
}
function renderMultiple(q){
  // 整组判分模式下不显示确认按钮（统一提交）
  const btn = state.scoring==="instant"
    ? `<div class="multi-actions"><button class="btn-primary" onclick="confirmMulti('${q.k}')">确认作答</button></div>` : "";
  return optsHtml(q, true) + btn;
}
function renderFill(q){
  const n = Array.isArray(q.a) ? q.a.length : 1;
  const batch = state.scoring === "batch";
  let html = `<div class="fill-inputs">`;
  for(let i=0;i<n;i++){
    const label = n>1 ? `第${"一二三四五六七八九"[i]||i+1}空` : "答案";
    html += `<div class="fill-row"><span class="fill-label">${label}</span>
      <input class="fill-input" data-i="${i}" ${state.batchSubmitted?"disabled":""} placeholder="输入你的答案${batch?"":"，回车提交"}" autocomplete="off"
        oninput="fillInputChanged('${q.k}', this)"></div>`;
  }
  html += `</div>`;
  if(batch){
    html += `<div class="fill-actions" style="color:var(--text-muted);font-size:12.5px">整组判分模式下，填好后点上方「提交整组判分」统一对比</div>`;
  }else{
    html += `<div class="fill-actions"><button class="btn-primary" onclick="submitFill()">提交答案对比</button></div>`;
  }
  return html;
}
function fillInputChanged(qkey, el){
  if(state.batchSubmitted) return;
  const arr = Array.isArray(state.answers[qkey]) ? state.answers[qkey] : [];
  arr[parseInt(el.getAttribute("data-i"))] = el.value;
  state.answers[qkey] = arr;
  saveState();
  if(state.scoring==="batch") updateSubmitBtn();
}
function submitFill(){
  const item = cur(); if(!item) return;
  const q = item.q;
  if(q.a==null) return;
  if(currentRound().graded[q.k]!=null) return;
  const user = [...document.querySelectorAll(".fill-input")].map(el=>el.value.trim());
  if(user.every(v=>!v)){ showToast("先填写答案再提交"); return; }
  if(state.scoring==="batch"){ showToast("整组判分模式下统一提交"); return; }
  gradeFill(q, user, false);
}

/* ═══════════════ 作答与判分 ═══════════════ */
function onOptClick(qkey, v){
  const item = cur(); if(!item) return;
  const q = item.q;
  if(q.a==null) return; // 无答案题不可作答
  if(state.scoring==="batch"){
    if(state.batchSubmitted) return;
    if(q.t==="multiple"){
      const cur2 = state.answers[qkey]||[];
      const i = cur2.indexOf(v);
      if(i>=0) cur2.splice(i,1); else cur2.push(v);
      state.answers[qkey]=cur2;
      setOptionSelected(document.querySelector(`.opt[data-v="${v}"]`), cur2.includes(v));
    }else{
      state.answers[qkey]=v;
      document.querySelectorAll(".opt").forEach(el=>setOptionSelected(el, el.dataset.v===v));
    }
    saveState(); updateSubmitBtn();
    return;
  }
  // 即时判分：已答过就不再响应
  if(currentRound().graded[q.k]!=null) return;
  if(q.t==="multiple"){
    // 多选只切换选中，等确认
    const cur2 = state.answers[qkey]||[];
    const i = cur2.indexOf(v);
    if(i>=0) cur2.splice(i,1); else cur2.push(v);
    state.answers[qkey]=cur2;
    saveState();
    setOptionSelected(document.querySelector(`.opt[data-v="${v}"]`), cur2.includes(v));
    return;
  }
  if(q.t==="single"){ gradeSingle(q, v, false); return; }
  if(q.t==="judge"){ renderJudgeFeedback(q, v, false); return; }
}

function confirmMulti(qkey){
  const item = cur(); if(!item) return;
  const sel = (state.answers[qkey]||[]).sort().join("");
  if(!sel){ showToast("请先选择选项"); return; }
  if(state.scoring==="batch"){ showToast("整组判分模式下统一提交"); return; }
  if(currentRound().graded[qkey]!=null) return;
  renderMultiFeedback(item.q, sel.split(""), false);
}

function markAnswered(q, correct, userAns){
  markAnsweredSilent(q, correct, true);
  currentRound().graded[q.k]=userAns;
  saveState(); renderStats(); renderWrongList();
  startAutoAdvance(q);
}

function renderSavedFeedback(q, answer){
  if(!canAutoGrade(q) || answer==="__revealed__") revealFill(q, true);
  else if(q.t==="single") gradeSingle(q, answer, true);
  else if(q.t==="judge") renderJudgeFeedback(q, answer, true);
  else if(q.t==="multiple") renderMultiFeedback(q, Array.isArray(answer) ? answer : [], true);
  else if(q.t==="fill") gradeFill(q, Array.isArray(answer) ? answer : [], true);
}

function analysisHtml(q){
  const details = q.an?.trim() || q.note?.trim();
  const title = q.page && !q.an ? "核对提示" : "本题解析";
  return details ? `<div class="fb-analysis"><strong class="fb-analysis-title">${title}</strong>${renderText(details)}</div>` : "";
}

function feedbackHtml(q, correct){
  const [srcLabel, srcCls] = SRC_LABEL[q.src]||SRC_LABEL.unknown;
  const result = correct==null ? "未作答" : correct ? "✅ 回答正确" : "❌ 回答错误";
  let h = `<div class="fb-line1">${result}
    <span class="fb-src ${srcCls}">${srcLabel}</span></div>
    <div class="fb-answer">正确答案：<b>${renderText(answerToText(q))}</b></div>`;
  if(q.my && q.wrong){
    const myText = Array.isArray(q.my)? q.my.join("；") : q.my;
    h += `<div class="fb-my">你在学习通的答案：${escapeHtml(myText)}（被判错）</div>`;
  }
  return h + analysisHtml(q);
}
function showFeedback(q, correct, silent){
  const fb = document.getElementById("feedback");
  fb.className = "feedback show "+(correct==null?"neutral":correct?"ok":"no");
  fb.innerHTML = feedbackHtml(q, correct);
  if(!silent) scrollToReview();
}

function gradeSingle(q, picked, silent){
  const correct = picked===q.a;
  document.querySelectorAll(".opt").forEach(el=>{
    const v = el.getAttribute("data-v");
    setOptionSelected(el, v===picked);
    el.classList.add("disabled");
    el.disabled = true;
    if(v===q.a) el.classList.add("correct");
    else if(v===picked && picked!==q.a) el.classList.add("wrong");
  });
  if(!silent) markAnswered(q, correct, picked);
  showFeedback(q, picked==null ? null : correct, silent);
}
function renderJudgeFeedback(q, picked, silent){
  const correct = picked===q.a;
  document.querySelectorAll(".opt").forEach(el=>{
    const v = el.getAttribute("data-v");
    setOptionSelected(el, v===picked);
    el.classList.add("disabled");
    el.disabled = true;
    if(v===q.a) el.classList.add("correct");
    else if(v===picked) el.classList.add("wrong");
  });
  if(!silent) markAnswered(q, correct, picked);
  showFeedback(q, picked==null ? null : correct, silent);
}
function renderMultiFeedback(q, selArr, silent){
  const picked = selArr.slice().sort().join("");
  const correct = picked===String(q.a).split("").sort().join("");
  document.querySelectorAll(".opt").forEach(el=>{
    const v = el.getAttribute("data-v");
    el.classList.add("disabled");
    el.disabled = true;
    const inAns = String(q.a).includes(v), inPick = selArr.includes(v);
    setOptionSelected(el, inPick);
    if(inAns) el.classList.add("correct");
    if(inPick && !inAns) el.classList.add("wrong");
  });
  const btn = document.querySelector(".multi-actions");
  if(btn) btn.style.display="none";
  if(!silent) markAnswered(q, correct, selArr);
  showFeedback(q, selArr.length ? correct : null, silent);
}

/* ── 填空答案对比（宽松匹配：全半角/空格/标点/数值/括号别名/包含关系） ── */
function normalizeAnswer(s){
  return String(s||"").toLowerCase()
    .replace(/[\s\u3000]/g,"")
    .replace(/[（(]/g,"(").replace(/[）)]/g,")")
    .replace(/[，,。.、；;：:？?！!"'“”‘’·]/g,"")
    .replace(/[—–]/g,"-");
}
function answerVariants(a){
  const raw = String(a||"");
  const list = [raw];
  const m = raw.match(/^(.*?)[（(]([^）)]*)[）)]\s*$/);
  if(m){ list.push(m[1], m[2]); }
  raw.split(/[或\/]/).forEach(x=>{ const s=x.trim(); if(s && s.length>1) list.push(s); });
  return [...new Set(list.map(normalizeAnswer).filter(Boolean))];
}
function judgeBlank(user, correct){
  const u = normalizeAnswer(user);
  if(!u) return false;
  const vs = answerVariants(correct);
  if(vs.includes(u)) return true;
  // 数值对比：380 / 380V / 380.0
  const un = u.match(/-?\d+(?:\.\d+)?/), cn = String(correct).match(/-?\d+(?:\.\d+)?/);
  if(un && cn && parseFloat(un[0]) === parseFloat(cn[0])) return true;
  // 包含关系（双方都足够长才判）
  if(vs.some(v => v.length>=2 && u.length>=2 && (u.includes(v) || v.includes(u)))) return true;
  return false;
}
function gradeFill(q, userArr, silent){
  const correctArr = Array.isArray(q.a) ? q.a : [q.a];
  const marks = correctArr.map((c,i)=>judgeBlank(userArr[i]||"", c));
  const allRight = marks.every(Boolean);
  [...document.querySelectorAll(".fill-input")].forEach((el,i)=>{
    el.value = userArr[i] || el.value || "";
    el.disabled = true;
    el.classList.add(marks[i] ? "ok" : "bad");
  });
  const fb = document.getElementById("feedback");
  const [srcLabel, srcCls] = SRC_LABEL[q.src] || SRC_LABEL.unknown;
  fb.className = "feedback show " + (allRight ? "ok" : "no");
  const result = !userArr.some(value=>String(value ?? "").trim()) ? "未作答" : allRight ? "✅ 全部答对" : "❌ 有错误";
  let h = `<div class="fb-line1">${result} <span class="fb-src ${srcCls}">${srcLabel}</span></div>`;
  correctArr.forEach((c,i)=>{
    const ok = marks[i];
    const u = String(userArr[i]||"").trim();
    h += `<div class="fb-blank ${ok?"ok":"bad"}"><span class="fb-mark">${ok?"✓":"✗"}</span> 第${"一二三四五六七八九"[i]||i+1}空：你写「${escapeHtml(u||"（空）")}」`;
    h += ok ? "，正确" : `，标准答案是「${escapeHtml(c)}」`;
    h += `</div>`;
  });
  if(q.my && q.wrong){
    const myText = Array.isArray(q.my) ? q.my.join("；") : q.my;
    h += `<div class="fb-my">你在学习通的答案：${escapeHtml(myText)}（被判错）</div>`;
  }
  h += analysisHtml(q);
  if(!allRight) h += `<div class="fb-override"><button class="btn-outline" onclick="overrideFill()" style="border-color:var(--correct);color:var(--correct)">我的答案也对（手动改判为对）</button></div>`;
  fb.innerHTML = h;
  if(!silent){
    markAnswered(q, allRight, userArr);
    scrollToReview();
  }
}
function overrideFill(){
  const item = cur(); if(!item) return;
  const q = item.q;
  const r = state.records[q.k];
  if(r && r.c < r.t) r.c = r.t;
  delete state.wrongBook[q.k];
  saveState(); renderStats(); renderWrongList();
  const fb = document.getElementById("feedback");
  fb.className = "feedback show ok";
  const line = fb.querySelector(".fb-line1");
  if(line) line.innerHTML = `✅ 已手动改判为正确 <span class="fb-src fb-src-verified">答案已验证</span>`;
  const btn = fb.querySelector(".fb-override"); if(btn) btn.remove();
  showToast("已记为答对");
}

function revealFill(q, silent){
  const item = cur(); if(!item && !q) return;
  q = q || item.q;
  const area = document.querySelector(".fill-reveal");
  if(area){
    const canSelfMark = q.a!=null && state.scoring==="instant" && currentRound().graded[q.k]==null;
    area.innerHTML = canSelfMark ? `<div class="selfmark">
      <button class="btn-outline" style="border-color:var(--correct);color:var(--correct)" onclick="selfMark(true)">✓ 我答对了</button>
      <button class="btn-outline" style="border-color:var(--wrong);color:var(--wrong)" onclick="selfMark(false)">✗ 我答错了</button>
    </div>` : "";
  }
  const fb = document.getElementById("feedback");
  fb.className = "feedback show ok";
  const [srcLabel, srcCls] = SRC_LABEL[q.src]||SRC_LABEL.unknown;
  let h = `<div class="fb-line1">📖 ${q.a==null ? "参考信息" : "参考答案"} <span class="fb-src ${srcCls}">${srcLabel}</span></div>`;
  if(q.a!=null) h += `<div class="fb-answer"><b>${renderText(answerToText(q))}</b></div>`;
  if(q.my && q.wrong){
    const myText = Array.isArray(q.my)? q.my.join("；") : q.my;
    h += `<div class="fb-my">你在学习通的答案：${escapeHtml(myText)}（被判错）</div>`;
  }
  fb.innerHTML = h + analysisHtml(q);
  if(!silent){
    if(state.scoring==="instant") startAutoAdvance(q);
    scrollToReview();
  }
}
function selfMark(correct){
  const item = cur(); if(!item) return;
  if(state.scoring!=="instant" || currentRound().graded[item.q.k]!=null) return;
  markAnswered(item.q, correct, "__revealed__");
  revealFill(item.q, true);
  showToast(correct?"已记录：答对":"已加入错题本");
}

/* ═══════════════ 整组判分 ═══════════════ */
function canAutoGrade(q){
  return q.a!=null && (q.t==="single"||q.t==="multiple"||q.t==="judge"||q.t==="fill");
}
function updateSubmitBtn(){
  const btn = document.getElementById("btnSubmitAll");
  btn.hidden = state.scoring!=="batch" || !state.list.length;
  if(btn.hidden) return;
  const answered = state.list.filter(({bankIdx,qIdx})=>{
    const a=state.answers[activeBanks[bankIdx].questions[qIdx].k]; return Array.isArray(a)? a.some(x=>x && String(x).trim()) : a!=null;
  }).length;
  btn.textContent = state.batchSubmitted ? "已提交" : `提交整组判分（已答 ${answered} 题）`;
  btn.disabled = state.batchSubmitted;
}
function submitAll(){
  if(state.batchSubmitted || !state.list.length) return;
  let right=0, total=0, skipped=0;
  state.list.forEach(it=>{
    const q = activeBanks[it.bankIdx].questions[it.qIdx];
    if(!canAutoGrade(q)){ skipped++; return; }
    total++;
    const ans = state.answers[q.k];
    let correct = false;
    if(q.t==="fill"){
      const user = Array.isArray(ans) ? ans : [];
      const correctArr = Array.isArray(q.a) ? q.a : [q.a];
      correct = correctArr.every((c,i)=>judgeBlank(user[i]||"", c));
    }else{
      const userPicked = Array.isArray(ans)? ans.slice().sort().join("") : ans;
      const rightAns = q.t==="multiple"? String(q.a).split("").sort().join("") : q.a;
      correct = userPicked!=null && userPicked===rightAns;
    }
    if(correct) right++;
    markAnsweredSilent(q, correct, Array.isArray(ans) ? ans.some(v=>String(v ?? "").trim()) : ans!=null && ans!=="");
  });
  currentRound().result = {right,total,skipped};
  currentRound().list = state.list.map(({bankIdx,qIdx})=>({bankIdx,qIdx}));
  state.pos = 0;
  savePosition(); renderStats(); renderWrongList();
  renderQuestion();
  document.getElementById("questionCard").scrollIntoView({block:"nearest"});
}
function renderBatchResult(){
  const result = currentRound().result;
  document.getElementById("batchResult").classList.toggle("show", !!result);
  if(!result) return;
  const {right,total,skipped} = result;
  const pct = total? Math.round(right/total*100) : 0;
  document.getElementById("batchScore").textContent = total? `${right} / ${total}` : "-";
  document.getElementById("batchDetail").textContent =
    total? `正确率 ${pct}%${skipped?`，另有 ${skipped} 道题未参与自动判分`:""}`
         : "本组没有可自动判分的题目";

}
function markAnsweredSilent(q, correct, attempted){
  const r = state.records[q.k]||{t:0,c:0};
  r.t++; if(correct) r.c++;
  state.records[q.k]=r;
  if(attempted && !correct) state.wrongBook[q.k]=true;
}

/* ═══════════════ 统计与错题本 ═══════════════ */
function renderStats(){
  let t=0,c=0;
  Object.values(state.records).forEach(r=>{ t+=r.t; c+=r.c; });
  document.getElementById("statOverall").textContent = t? Math.round(c/t*100)+"%" : "-";
  document.getElementById("statTotal").textContent = t;
  document.getElementById("statWrongCount").textContent = Object.keys(state.wrongBook).length;
  const total = activeBanks.reduce((s,b)=>s+b.questions.length,0);
  const done = Object.keys(state.records).length;
  const pct = total? Math.round(done/total*1000)/10:0;
  document.getElementById("progressBar").style.width = pct+"%";
  document.getElementById("overallProgress").setAttribute("aria-valuenow", pct);
  document.getElementById("progressPercent").textContent = pct+"%";
  document.getElementById("progressLabel").textContent = `已完成 ${done} / ${total} 题`;

  // 各题库正确率
  const bs = document.getElementById("bankStats");
  let html = "";
  activeBanks.forEach((b)=>{
    let bt=0, bc=0;
    b.questions.forEach(q=>{
      const r = state.records[q.k];
      if(r){ bt+=r.t; bc+=r.c; }
    });
    if(bt) html += `<div class="bank-stat"><span class="bs-name">${escapeHtml(b.section)} ${escapeHtml(b.name)}</span><span class="bs-val">${Math.round(bc/bt*100)}%</span></div>`;
  });
  bs.innerHTML = html || `<p class="side-empty">还没有答题记录</p>`;
}
function renderWrongList(){
  const el = document.getElementById("wrongList");
  const keys = Object.keys(state.wrongBook);
  if(!keys.length){ el.innerHTML = `<p class="side-empty">答错的题会自动收录在这里。</p>`; return; }
  el.innerHTML = keys.slice(0,30).map(k=>{
    const f = findQuestion(k); if(!f) return "";
    const bank = activeBanks[f.bankIdx];
    const stemText = f.q.s.replace(/!\[\]\([^)]+\)/g,"[图]").slice(0,26);
    return `<button class="wrong-item" onclick="jumpTo('${k}')">${escapeHtml(bank.section)} · ${escapeHtml(stemText)}…</button>`;
  }).join("");
}
function jumpTo(qkey){
  const f = findQuestion(qkey); if(!f) return;
  state.mode = "single";
  state.bankIndex = f.bankIdx;
  state.chapter = "all";
  buildList();
  state.pos = f.qIdx;
  savePosition();
  saveState(); renderAll();
  window.scrollTo({top:0, behavior:"smooth"});
}

/* ═══════════════ 收藏 ═══════════════ */
function toggleFav(qkey){
  if(state.favs[qkey]){ delete state.favs[qkey]; showToast("已取消收藏"); }
  else{ state.favs[qkey]=true; showToast("已收藏 ★"); }
  saveState();
  if(state.mode==="fav"){ buildList(); }
  renderQuestion();
}

/* ═══════════════ 导航与模式 ═══════════════ */
function stopAutoAdvance(){
  if(!autoAdvance) return;
  clearTimeout(autoAdvance.timeout);
  autoAdvance = null;
  document.getElementById("advanceControls").hidden = true;
}

function startAutoAdvance(q){
  if(autoAdvance || state.pos>=state.list.length-1) return;
  autoAdvance = {
    questionKey:q.k,
    round:currentRound(),
    deadline:performance.now()+AUTO_ADVANCE_MS,
    pausedRemaining:null
  };
  document.getElementById("advanceControls").hidden = false;
  document.getElementById("advanceToggle").textContent = "暂停倒计时";
  tickAutoAdvance(autoAdvance);
}

function tickAutoAdvance(timer){
  if(autoAdvance!==timer || timer.pausedRemaining!=null) return;
  const remaining = timer.deadline-performance.now();
  if(remaining<=0){
    stopAutoAdvance();
    goNext();
    return;
  }
  const label = document.getElementById("advanceCountdown");
  label.textContent = `${Math.ceil(remaining/1000)} 秒后自动下一题`;
  timer.timeout = setTimeout(()=>tickAutoAdvance(timer),Math.min(1000,remaining));
}

function toggleAutoAdvance(){
  const timer = autoAdvance;
  if(!timer) return;
  const button = document.getElementById("advanceToggle");
  if(timer.pausedRemaining==null){
    timer.pausedRemaining = Math.max(0,timer.deadline-performance.now());
    clearTimeout(timer.timeout);
    document.getElementById("advanceCountdown").textContent = "已暂停自动切题";
    button.textContent = "继续倒计时";
  }else{
    timer.deadline = performance.now()+timer.pausedRemaining;
    timer.pausedRemaining = null;
    button.textContent = "暂停倒计时";
    tickAutoAdvance(timer);
  }
}

function scrollToReview(){
  if(!window.matchMedia?.("(max-width:640px)").matches) return;
  const controls = document.getElementById("advanceControls");
  const target = controls.hidden ? document.getElementById("feedback") : controls;
  target.scrollIntoView({block:"nearest"});
}

function savePosition(){
  const posKey = roundKey();
  state.positions[posKey]=state.pos;
  if(state.mode==="wrong" || state.mode==="fav"){
    const item = cur();
    if(item) state.reviewKeys[posKey]=item.q.k;
    else delete state.reviewKeys[posKey];
  }
  saveState();
}
function moveQuestion(offset){
  const next = state.pos+offset;
  if(next<0 || next>=state.list.length) return;
  state.pos = next;
  savePosition();
  renderQuestion();
  document.getElementById("questionCard").scrollIntoView({block:"start"});
}
function goPrev(){ moveQuestion(-1); }
function goNext(){ moveQuestion(1); }
function switchMode(m){
  state.mode = m;
  buildList(); saveState(); renderAll();
}
function setChapter(c){
  state.chapter = c;
  renderBankSelect();
  state.bankIndex = parseInt(document.getElementById("bankSelect").value)||0;
  buildList(); saveState(); renderAll();
}
function onBankChange(){
  state.bankIndex = parseInt(document.getElementById("bankSelect").value)||0;
  buildList(); saveState(); renderAll();
}
function setScoring(s){
  if(state.scoring===s) return;
  state.scoring = s;
  buildList(); saveState(); renderQuestion();
}
function restartCurrent(){
  showModal("重新开始", "将回到本题库第一题，答题记录保留。", ()=>{
    delete state.rounds[roundKey()];
    state.pos = 0; savePosition();
    if(state.mode==="all"){ state.allOrder=null; }
    buildList(); saveState(); renderAll();
  });
}

/* ═══════════════ 弹窗 ═══════════════ */
function showModal(title, msg, onConfirm, requireResetText=false){
  document.getElementById("modalTitle").textContent = title;
  document.getElementById("modalMsg").textContent = msg;
  const btn = document.getElementById("modalConfirmBtn");
  const input = document.getElementById("resetText");
  input.hidden = !requireResetText;
  input.value = "";
  btn.disabled = requireResetText;
  input.oninput = ()=>{ btn.disabled = input.value.trim()!=="重置"; };
  btn.onclick = ()=>{ if(!btn.disabled){ closeModal(); onConfirm(); } };
  document.getElementById("modalOverlay").classList.add("show");
}
function closeModal(){ document.getElementById("modalOverlay").classList.remove("show"); }
function confirmReset(kind){
  if(kind==="progress"){
    showModal("重置全部进度", "将清空当前板块的答题记录、各题组正确率和位置，错题本与收藏保留。确定吗？", ()=>{
      state.records = {}; state.positions = {}; state.reviewKeys = {}; state.rounds = {}; buildList();
      saveState(); renderAll(); showToast("进度已重置");
    });
  }else{
    showModal("重置错题本（1/2）", `将清空当前板块的 ${Object.keys(state.wrongBook).length} 道历史错题，并将该板块的练习恢复为未作答，包括已交卷的整组练习。答题统计和收藏会保留。继续吗？`, ()=>{
      showModal("最后确认（2/2）", "请输入“重置”并确认。清空后会重新记录今后答错的题。", ()=>{
        state.wrongBook = {};
        state.rounds = {};
        state.positions = {};
        state.reviewKeys = {};
        buildList();
        saveState(); renderAll(); showToast("已清空错题本，所有练习均可重新作答");
      }, true);
    });
  }
}

/* ═══════════════ 键盘 ═══════════════ */
document.addEventListener("keydown", (e)=>{
  if(e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
  if(e.target.tagName==="INPUT"||e.target.tagName==="TEXTAREA"||e.target.tagName==="SELECT") return;
  if(document.getElementById("modalOverlay").classList.contains("show") || e.target.closest?.("dialog,#aiPanel")) return;
  if((e.key===" " || e.key==="Enter") && e.target.closest?.("button,summary,a")) return;
  const item = cur(); if(!item) return;
  const q = item.q;
  if(e.key==="ArrowLeft"){ goPrev(); e.preventDefault(); }
  else if(e.key==="ArrowRight"){ goNext(); e.preventDefault(); }
  else if(e.key===" " && !canAutoGrade(q)){ revealFill(null,false); e.preventDefault(); }
  else if(e.key==="Enter" && q.t==="multiple"){ confirmMulti(q.k); e.preventDefault(); }
  else if(/^[1-9a-eA-E]$/.test(e.key)){
    let v = null;
    if(q.t==="judge") v = (e.key==="1")?"对":(e.key==="2")?"错":null;
    else{
      const letters = Object.keys(q.o||{});
      const idx = /^[1-9]$/.test(e.key)? parseInt(e.key)-1 : e.key.toUpperCase().charCodeAt(0)-65;
      v = letters[idx]||null;
    }
    if(v){ onOptClick(q.k, v); e.preventDefault(); }
  }
});

/* 填空输入框：回车提交对比 */
document.addEventListener("keydown", (e)=>{
  if(e.key==="Enter" && e.target && e.target.classList && e.target.classList.contains("fill-input")){
    e.preventDefault();
    if(state.scoring==="instant") submitFill();
  }
});

/* ═══════════════ AI 助教（DeepSeek · 密码解锁） ═══════════════
   设计要点（重要，别改成"Key 写在代码里"）：
   1. API Key 不以任何形式明文存在于代码或仓库里。它用「使用密码」经 PBKDF2 派生出的
      密钥做 AES-GCM 加密，密文放在 js/ai-config.js（只有 iv/salt/ciphertext）。
   2. 用户输入使用密码 → 派生密钥 → 解密 → 得到 Key，只留在内存 + 本标签页 sessionStorage。
      密码错时 GCM 认证失败，解不出来，AI 面板保持锁定。
   3. 不输密码 / 密码错：刷题、判分、错题本、收藏全部正常，只是没有 AI。
   4. DeepSeek 支持浏览器直接跨域（实测 OPTIONS 返回 access-control-allow-origin），
      所以纯静态 GitHub Pages 就能跑，不需要任何后端代理。
   5. crypto.subtle 只在 https 或 localhost 可用：用 file:// 双击打开时 AI 不可用（刷题不受影响）。 */
const AI_ENDPOINT = "https://api.deepseek.com/chat/completions";
const AI_MODEL = "deepseek-chat";
const AI_RATE = {perMin: 6, perDay: 150};   // 浏览器端限流（防朋友之间手滑刷爆额度）
const AI_SESSION_KEY = "med2_ai_key";
const AI_OPEN_KEY = "med2_ai_open";
const AI_RATE_KEY = "med2_ai_rate";
const aiConfigured = Boolean(window.AI_CONFIG?.ciphertext);
const aiState = {quote:null, history:[], streaming:false, abort:null, key:null, rate:{}};

/* ── 基础工具：base64 / 派生 / 解密 ── */
function b64ToBytes(b64){
  const s = atob(String(b64||""));
  const a = new Uint8Array(s.length);
  for(let i=0;i<s.length;i++) a[i] = s.charCodeAt(i);
  return a;
}
function aiHasCrypto(){
  return !!(window.crypto && window.crypto.subtle && window.crypto.subtle.importKey);
}
async function aiDeriveKey(password, saltBytes, iterations){
  const base = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {name:"PBKDF2", salt:saltBytes, iterations, hash:"SHA-256"},
    base, {name:"AES-GCM", length:256}, false, ["decrypt"]);
}
/** 用密码解出 API Key；密码错会抛异常（GCM 认证失败） */
async function aiDecryptKey(password){
  const cfg = window.AI_CONFIG;
  if(!cfg || !cfg.ciphertext) throw new Error("站点没有内置 AI 配置（js/ai-config.js 缺失）");
  const key = await aiDeriveKey(password, b64ToBytes(cfg.salt), cfg.iterations || 200000);
  const plain = await crypto.subtle.decrypt(
    {name:"AES-GCM", iv:b64ToBytes(cfg.iv)}, key, b64ToBytes(cfg.ciphertext));
  return new TextDecoder().decode(plain).trim();
}

/* ── 解锁 / 锁定 ── */
function aiIsUnlocked(){ return !!aiState.key; }
async function aiUnlock(password, quiet){
  if(!aiHasCrypto()){
    showToast("当前环境不支持加密接口（需 https 或 localhost）");
    return false;
  }
  try{
    const key = await aiDecryptKey(password);
    if(!key) throw new Error("空 Key");
    aiState.key = key;
    try{ sessionStorage.setItem(AI_SESSION_KEY, key); }catch(e){}
    aiRefreshLockUI();
    if(!quiet) showToast("AI 已解锁");
    return true;
  }catch(e){
    aiState.key = null;
    aiRefreshLockUI();
    if(!quiet) showToast("密码不对，AI 未解锁");
    return false;
  }
}
function aiLock(){
  aiState.key = null;
  try{ sessionStorage.removeItem(AI_SESSION_KEY); }catch(e){}
  aiRefreshLockUI();
  showToast("已锁定 AI");
}
function aiUnlockUI(){
  const el = document.getElementById("aiPwdInput");
  const pwd = el ? el.value.trim() : "";
  if(!pwd){ showToast("先输入使用密码"); return; }
  aiUnlock(pwd).then(ok=>{ if(ok && el) el.value = ""; });
}
/** 面板顶部那条快捷解锁（不点 ⚙ 也能解锁） */
function aiUnlockQuick(){
  const el = document.getElementById("aiLockPwd");
  const hint = document.getElementById("aiLockHint");
  const pwd = el ? el.value.trim() : "";
  if(!pwd){ showToast("先输入使用密码"); return; }
  aiUnlock(pwd, true).then(ok=>{
    if(ok){
      if(el) el.value = "";
      aiRenderWelcome();
      showToast("AI 已解锁");
    }else if(hint){
      hint.textContent = "密码不对，再试一次";
      hint.classList.add("err");
    }
  });
}
function aiLockUI(){ aiLock(); aiRenderWelcome(); }
function aiRefreshLockUI(){
  const st = document.getElementById("aiLockState");
  const fab = document.getElementById("aiFab");
  const bar = document.getElementById("aiLockBar");
  const hint = document.getElementById("aiLockHint");
  const unlocked = aiIsUnlocked();
  if(st) st.textContent = unlocked ? "已解锁" : "未解锁";
  if(st) st.className = unlocked ? "ok" : "";
  if(fab) fab.textContent = unlocked ? "✨ AI 助教" : "🔒 AI 助教";
  if(bar) bar.classList.toggle("show", aiConfigured && !unlocked);
  if(unlocked && hint){ hint.textContent = "不输密码也能正常刷题，只是用不了 AI"; hint.classList.remove("err"); }
}
/** 刷新页面后，同一标签页内免重复输密码（关闭标签页即失效） */
function aiRestoreSession(){
  try{
    const k = sessionStorage.getItem(AI_SESSION_KEY);
    if(k) aiState.key = k;
  }catch(e){}
}

/* ── 模型与限流 ── */
function aiTogglePanel(open){
  const panel = document.getElementById("aiPanel");
  const willOpen = (typeof open === "boolean") ? open : !panel.classList.contains("open");
  const returnFocus = !willOpen && panel.contains(document.activeElement);
  panel.classList.toggle("open", willOpen);
  panel.inert = !willOpen;
  document.body.classList.toggle("ai-docked", willOpen);
  const fab = document.getElementById("aiFab");
  fab.setAttribute("aria-expanded", willOpen);
  if(returnFocus) fab.focus({preventScroll:true});
  try{ localStorage.setItem(AI_OPEN_KEY, willOpen ? "1" : "0"); }catch(e){}
  if(willOpen && aiConfigured){ aiUsageTip(); aiRefreshLockUI(); }
}
function aiToggleSettings(){
  const el = document.getElementById("aiSettings");
  el.style.display = el.style.display==="none" ? "block" : "none";
  if(el.style.display==="block"){ aiUsageTip(); aiRefreshLockUI(); }
}
function aiRateRecord(){
  try{
    const saved = JSON.parse(localStorage.getItem(AI_RATE_KEY));
    if(saved && typeof saved==="object") return saved;
  }catch(e){}
  return aiState.rate;
}
function aiUsageTip(){
  const el = document.getElementById("aiUsageTip");
  if(!el) return;
  const r = aiRateRecord();
  const today = new Date().toDateString();
  const used = (r.day===today ? r.count : 0) || 0;
  el.textContent = `模型 ${AI_MODEL} · 今日已用 ${used}/${AI_RATE.perDay} 次 · 限流 ${AI_RATE.perMin} 次/分钟`;
}
function aiRateOk(){
  const now = Date.now();
  let r = aiRateRecord();
  const today = new Date().toDateString();
  if(r.day!==today) r = {day:today, count:0, ts:[]};
  r.ts = (r.ts||[]).filter(t=>now-t<60000);
  if(r.count>=AI_RATE.perDay){ showToast(`今日已达 ${AI_RATE.perDay} 次上限，明天再来`); return false; }
  if(r.ts.length>=AI_RATE.perMin){ showToast("太快了，歇 1 分钟再问"); return false; }
  r.count++; r.ts.push(now);
  aiState.rate = r;
  try{ localStorage.setItem(AI_RATE_KEY, JSON.stringify(r)); }catch(e){}
  aiUsageTip();
  return true;
}
function aiClear(){ aiState.history = []; aiState.quote = null; aiRenderQuote(); aiRenderWelcome(); showToast("对话已清空"); }

/* ── 极简 markdown 渲染（加粗/代码/换行） ── */
function mdLite(t){
  let h = escapeHtml(t);
  h = h.replace(/\*\*([^*]+)\*\*/g,"<b>$1</b>")
       .replace(/`([^`]+)`/g,"<code>$1</code>")
       .replace(/\n/g,"<br>");
  return h;
}

/* ── 面板消息渲染 ── */
function aiRenderWelcome(){
  const box = document.getElementById("aiMsgs");
  if(aiState.history.length) return;
  if(!aiConfigured){
    box.innerHTML = '<div class="ai-welcome">AI 助教尚未配置。</div>';
    return;
  }
  const lockTip = aiIsUnlocked() ? "" :
    `<div class="ai-chip" onclick="aiToggleSettings()">🔒 先输入使用密码解锁 AI</div>`;
  box.innerHTML = `<div class="ai-welcome">
    我可以结合当前题库的题目和解析，讲题、出类似题、总结考点。<br>
    💡 小技巧：在题目里<b>用鼠标划选</b>内容，点「✨ 问 AI」即可针对选中部分提问。<br>
    💡 公式我会用 $LaTeX$ 写，站内已内置 KaTeX，能正常显示。<br>
    对话不保存，刷新即清空。
    <div class="ai-chips">
      ${lockTip}
      <div class="ai-chip" onclick="aiChip('请讲解当前这道题：先给结论，再讲原理和考点。')">讲解当前这道题</div>
      <div class="ai-chip" onclick="aiChip('这道题涉及哪些考点？容易错在哪？')">考点分析</div>
      <div class="ai-chip" onclick="aiChip('根据当前这道题出 2 道类似的选择题考我，先不要给答案。')">出道类似题考我</div>
      <div class="ai-chip" onclick="aiChip('总结这一章的易错点。')">本章易错点</div>
    </div>
  </div>`;
}
function aiAddMsg(role, text, quote){
  const box = document.getElementById("aiMsgs");
  const welcome = box.querySelector(".ai-welcome");
  if(welcome) box.innerHTML = "";
  const div = document.createElement("div");
  div.className = "ai-msg "+role;
  let inner = "";
  if(quote && quote.text) inner += `<div class="ai-quote-ref">📌 ${escapeHtml(quote.text.slice(0,80))}${quote.text.length>40?"…":""}${quote.images&&quote.images.length?`（含 ${quote.images.length} 张图）`:""}</div>`;
  inner += `<div class="ai-bubble">${role==="user"?escapeHtml(text):mdLite(text)}</div>`;
  div.innerHTML = inner;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
  return div;
}
function aiChip(text){ aiSend(text); }
function aiAskCurrent(){
  if(!document.getElementById("aiPanel").classList.contains("open")) aiTogglePanel();
  aiSend("请讲解当前这道题：先给结论，再讲原理和考点。");
}

/* ── 划词引用 ── */
function aiRenderQuote(){
  const el = document.getElementById("aiQuote");
  const q = aiState.quote;
  if(!q){ el.className = "ai-quote"; el.innerHTML = ""; return; }
  el.className = "ai-quote show";
  el.innerHTML = `<span class="q-text">📌 ${escapeHtml(q.text.slice(0,50))}${q.text.length>50?"…":""}${q.images.length?`（${q.images.length} 张图）`:""}</span>
    <button onclick="aiState.quote=null;aiRenderQuote()" title="移除">✕</button>`;
}
document.addEventListener("mouseup", (e)=>{
  if(!aiConfigured) return;
  const float = document.getElementById("askFloat");
  if(float.contains(e.target)) return;
  setTimeout(()=>{
    const sel = window.getSelection();
    // 选区塌陷时不隐藏——按钮保持固定，直到点它 / 按 Esc / 翻题
    if(!sel || sel.isCollapsed) return;
    const text = sel.toString().trim();
    const anchor = sel.anchorNode ? (sel.anchorNode.nodeType===3 ? sel.anchorNode.parentElement : sel.anchorNode) : null;
    if(text.length<2 || !anchor || !anchor.closest(".q-card")) return;
    try{
      const range = sel.getRangeAt(0);
      const imgs = Array.from(range.cloneContents().querySelectorAll("img")).map(i=>i.src);
      const rect = range.getBoundingClientRect();
      float._sel = {text, images:imgs};
      float.style.left = Math.max(8, Math.min(rect.left + rect.width/2 - 44, window.innerWidth-100)) + "px";
      float.style.top = Math.max(60, rect.top - 40) + "px";
      float.style.display = "block";
    }catch(err){}
  }, 10);
});
// Esc 关闭划词按钮
document.addEventListener("keydown", (e)=>{
  if(e.key==="Escape") document.getElementById("askFloat").style.display="none";
});
document.getElementById("askFloat").addEventListener("click", ()=>{
  const float = document.getElementById("askFloat");
  if(float._sel){
    aiState.quote = float._sel;
    aiRenderQuote();
    if(!document.getElementById("aiPanel").classList.contains("open")) aiTogglePanel();
    document.getElementById("aiInput").focus();
  }
  float.style.display = "none";
  window.getSelection().removeAllRanges();
});

/* ── 上下文构建：当前题 + 题库检索 ── */
function aiStripMd(s, imgs){
  return String(s||"").replace(/!\[\]\(([^)\s]+)\)/g, (m,u)=>{ if(imgs) imgs.push(u); return "[图]"; });
}
function aiCurrentContext(){
  const item = cur();
  if(!item) return null;
  const q = activeBanks[item.bankIdx].questions[item.qIdx];
  const bank = activeBanks[item.bankIdx];
  const imgs = [];
  const number = q.no ?? q.k.split("#")[1] ?? item.qIdx+1;
  let t = `【当前题目】${bank.section} ${bank.name} 第${number}题（${q.label || TYPE_LABEL[q.t]}）\n题干：${aiStripMd(q.s, imgs)}`;
  if(q.o) t += "\n选项：" + Object.entries(q.o).map(([k,v])=>`${k}. ${aiStripMd(v, imgs)}`).join("；");
  t += "\n题库标注答案：" + (q.a==null ? "未知" : (Array.isArray(q.a) ? q.a.join("；") : q.a));
  if(q.an) t += "\n题库官方解析：" + aiStripMd(q.an, null);
  if(q.note) t += "\n题库备注：" + q.note;
  return {text:t, images:imgs};
}
function aiRetrieve(query){
  const q = String(query||"").toLowerCase();
  if(q.length<2) return [];
  const grams = new Set();
  for(let i=0;i<q.length-1;i++){ const g=q.slice(i,i+2); if(!/\s/.test(g)) grams.add(g); }
  const scored = [];
  activeBanks.forEach(b=>b.questions.forEach(qq=>{
    // 检索范围包含题干、选项、备注和官方解析——解析里往往有老师给的关键结论
    const text = (qq.s+" "+Object.values(qq.o||{}).join(" ")+" "+(qq.note||"")+" "+(qq.an||""))
      .replace(/!\[\]\([^)]+\)/g," ").toLowerCase();
    let s = 0;
    grams.forEach(g=>{ if(text.includes(g)) s += 2; });
    if(s>4) scored.push({s, b, q:qq});
  }));
  scored.sort((x,y)=>y.s-x.s);
  return scored.slice(0,4);
}

const AI_SYSTEM = [
  "你是《基础医学概论（Ⅱ）》刷题网站内置的 AI 助教，服务对象是正在复习这门课的大学生。",
  "回答规则：",
  "1. 全程使用中文；先给结论，再讲原理，最后点出考点；照顾基础薄弱的学生，必要时举例。",
  "2. 上下文里会提供「当前题目」「题库相关资料」（含老师给的官方解析），优先依据它们回答；引用题库时说明出处（章节题号）；官方解析与你自己的推理想法冲突时，以解析为准并说明分歧。",
  "3. 行内 LaTeX 公式用 $...$ 包裹，独立成行的公式用 $$...$$。站点会用 KaTeX 渲染。",
  "4. 学生划选了一段内容提问时，重点解释那段内容。",
  "5. 若题目正文里出现 [图] 占位（原题配图是图片，你看不到），要明确说明「这题有配图我看不到」，并基于文字条件给出思路，不要编造图里的数据。",
  "6. 不确定就明确说「不确定」，绝不编造；超出课程范围的问题简要回答并引导回课程。",
  "7. 不要在回答里输出 HTML 标签。"
].join("\n");

/* ── 调用 DeepSeek（流式，OpenAI 兼容协议，浏览器直连） ── */
async function aiCallAI(messages, key, onDelta, signal){
  const resp = await fetch(AI_ENDPOINT, {
    method:"POST",
    headers:{"Authorization":"Bearer "+key, "Content-Type":"application/json"},
    body: JSON.stringify({model:AI_MODEL, messages, stream:true, temperature:0.3}),
    signal
  });
  if(!resp.ok){
    const errText = await resp.text().catch(()=> "");
    const err = new Error("HTTP "+resp.status+" "+errText.slice(0,200));
    err.status = resp.status;
    throw err;
  }
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  while(true){
    const {done, value} = await reader.read();
    if(done) break;
    buf += dec.decode(value, {stream:true});
    let idx;
    while((idx = buf.indexOf("\n")) >= 0){
      const line = buf.slice(0, idx).trim(); buf = buf.slice(idx+1);
      if(!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if(data === "[DONE]") return;
      try{
        const j = JSON.parse(data);
        const d = j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content;
        if(d) onDelta(d);
      }catch(e){}
    }
  }
}

/* ── 发送 ── */
async function aiSend(preset){
  if(!aiConfigured) return;
  const input = document.getElementById("aiInput");
  const sendBtn = document.getElementById("aiSend");
  if(aiState.streaming){
    if(aiState.abort) aiState.abort.abort();
    return;
  }
  let text = (preset || input.value || "").trim();
  const quote = aiState.quote;
  if(!text && !quote){ showToast("先输入问题，或划选题干内容"); return; }
  if(!text && quote) text = "请解释我划选的这段内容。";
  const key = aiState.key;
  if(!key){
    if(!document.getElementById("aiPanel").classList.contains("open")) aiTogglePanel();
    document.getElementById("aiSettings").style.display = "block";
    aiAddMsg("ai", "AI 还没解锁。点右上角 ⚙，在「使用密码」里输入本站的 AI 使用密码即可。\n（刷题、判分、错题本都不受影响，只有 AI 需要密码。）");
    return;
  }
  if(!aiRateOk()) return;

  // 组上下文（DeepSeek 是纯文本模型，图片只以 [图] 占位，避免它误以为看得见）
  const parts = [];
  const ctx = aiCurrentContext();
  if(ctx) parts.push(ctx.text);
  if(quote){ parts.push("【我划选的内容】\n" + quote.text); }
  const hits = aiRetrieve(text + " " + (quote?quote.text:""));
  if(hits.length){
    const lines = hits.map((h,i)=>{
      const qi = h.q;
      const stem = aiStripMd(qi.s, null).slice(0, 120);
      const ans = qi.a==null ? "未知" : (Array.isArray(qi.a) ? qi.a.join("；") : qi.a);
      const an = qi.an ? " 官方解析：" + aiStripMd(qi.an, null).slice(0, 160) : "";
      return `${i+1}. 【${h.b.section} ${h.b.name}】${stem} … 答案：${ans}${an}${qi.note?(" 备注："+qi.note):""}`;
    });
    parts.push("【题库相关资料】\n" + lines.join("\n"));
  }
  parts.push("【我的问题】\n" + text);

  aiAddMsg("user", text, quote);
  input.value = ""; aiState.quote = null; aiRenderQuote();

  const bubbleDiv = aiAddMsg("ai", "…");
  const bubble = bubbleDiv.querySelector(".ai-bubble");
  aiState.streaming = true; aiState.abort = new AbortController();
  mathPaused = true;          // 流式期间别渲染公式，收尾统一渲染
  sendBtn.textContent = "停止";

  const messages = [{role:"system", content:AI_SYSTEM}]
    .concat(aiState.history.slice(-8))
    .concat([{role:"user", content:parts.join("\n\n")}]);

  let acc = "";
  try{
    await aiCallAI(messages, key, (d)=>{
      acc += d;
      bubble.innerHTML = mdLite(acc);
      const box = document.getElementById("aiMsgs");
      box.scrollTop = box.scrollHeight;
    }, aiState.abort.signal);
    if(!acc) acc = "（模型没有返回内容，请重试）";
  }catch(e){
    if(e && e.name === "AbortError"){
      acc = acc || "（已停止）";
    }else{
      let msg = "调用失败：" + (e && e.message ? e.message : e);
      if(e && e.status===401) msg += "\n💡 内置的 Key 已失效（可能被吊销或余额用完），需要站长更新。";
      else if(e && e.status===402) msg += "\n💡 DeepSeek 账户余额不足，需要站长充值。";
      else if(e && e.status===429) msg += "\n💡 请求太频繁，歇一会儿再试。";
      else if(e && /Failed to fetch|NetworkError|Load failed/i.test(String(e && e.message)))
        msg += "\n💡 网络不通或浏览器拦截了跨域请求：确认是 https 访问、关掉广告拦截插件再试。";
      acc = msg;
    }
  }
  bubble.innerHTML = mdLite(acc);
  mathPaused = false;
  renderMathIn(document.getElementById("aiMsgs"));   // 收尾时把回复里的 $...$ 渲染掉
  aiState.history.push({role:"user", content:text});
  aiState.history.push({role:"assistant", content:acc});
  if(aiState.history.length>20) aiState.history = aiState.history.slice(-20);
  aiState.streaming = false; aiState.abort = null;
  sendBtn.textContent = "发送";
}

// 输入框：Enter 发送，Shift+Enter 换行
document.getElementById("aiInput").addEventListener("keydown", (e)=>{
  if(e.key==="Enter" && !e.shiftKey){ e.preventDefault(); aiSend(); }
});
// 快捷解锁框：回车即解锁
document.getElementById("aiLockPwd").addEventListener("keydown", (e)=>{
  if(e.key==="Enter"){ e.preventDefault(); aiUnlockQuick(); }
});

/* ═══════════════ 渲染入口 ═══════════════ */
function renderAll(){
  for(const [id,module] of [["moduleFocus","focus"],["moduleSupplement","supplement"]]){
    const button = document.getElementById(id);
    button.classList.toggle("active",activeModule===module);
    button.setAttribute("aria-pressed",activeModule===module);
  }
  const total = activeBanks.reduce((sum,bank)=>sum+bank.questions.length,0);
  document.getElementById("bankSummary").textContent = `${activeChapters.size} 个章节 · ${activeBanks.length} 组练习 · ${total} 道题`;
  for(const [id,mode] of [["navSingle","single"],["navAll","all"],["navWrong","wrong"],["navFav","fav"]]){
    const button = document.getElementById(id);
    button.classList.toggle("active", state.mode===mode);
    button.setAttribute("aria-pressed", state.mode===mode);
  }
  renderChapterFilter();
  document.getElementById("modeBar").hidden = state.mode!=="single";
  renderBankSelect();
  renderQuestion();
  renderStats();
  renderWrongList();
}

function restoreStudy(){
  stopAutoAdvance();
  loadBankModule(studySync.getModule()==="supplement" ? "supplement" : "focus");
  renderAll();
}

function init(){
  restoreStudy();
  startMath();
  if(aiConfigured) aiRestoreSession();
  else{
    document.getElementById("aiSettingsButton").hidden = true;
    document.getElementById("aiInput").parentElement.style.display = "none";
  }
  aiRenderWelcome();
  aiRefreshLockUI();
  studySync.start();
  // 恢复面板停靠状态（刷新后保持打开）
  let wasOpen = false;
  try{ wasOpen = localStorage.getItem(AI_OPEN_KEY)==="1"; }catch(e){}
  if(wasOpen) aiTogglePanel(true);
}
init();
