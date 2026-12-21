// ═══════════════════════════════════════════════════════════════════
// turma.js — Código partilhado pelo Modo Turma (index.html + perspetiva/)
//
// Carregado por ambas as páginas depois do bloco <script> principal
// (que define TURMA_CODE, db, firebaseReady, turmaRole, etc.).
//
// Resolve 4 problemas de qualidade identificados:
//   1. Dois ficheiros quase idênticos  → este ficheiro elimina ~550 linhas
//      duplicadas (Jogo do Debate + alunoPickGame).
//   2. Listener leaks                  → beforeunload faz cleanup completo.
//   3. Race condition                  → _debateSessActive() centraliza
//      a guarda que evita que o quiz e o debate se sobreponham; também
//      stopListenDebateSession() tem dupla protecção no topo.
//   4. window.__debateSess (global)    → window._wt.debateSess (namespace).
// ═══════════════════════════════════════════════════════════════════

'use strict';

// ── Namespace weTHink ─────────────────────────────────────────────
window._wt = window._wt || { debateSess: null };

// Helper: indica se o debate está activo — usado pelo listener do quiz
// (listenTurmaCurrentQ) para não interferir.
function _debateSessActive() {
  const ds = window._wt.debateSess;
  return ds && (ds.state === 'active' || ds.state === 'swap' || ds.state === 'waiting');
}

// ── Fix 2: beforeunload — limpa todos os listeners ao fechar a tab ─
window.addEventListener('beforeunload', function () {
  if (typeof unregisterPresence     === 'function') unregisterPresence();
  if (typeof stopTurmaListeners     === 'function') stopTurmaListeners();
  stopListenDebateSession();
  stopDebateArgListeners();
  stopWatchDebateParticipants();
});

// Quando o tab volta a ser visível (mobile), renova presença se necessário.
document.addEventListener('visibilitychange', function () {
  if (document.visibilityState === 'visible'
      && typeof turmaRole !== 'undefined' && turmaRole === 'aluno'
      && typeof turmaActiveCode !== 'undefined' && turmaActiveCode
      && typeof registerPresence === 'function') {
    registerPresence(turmaActiveCode);
  }
});

// ════════════════════════════════════════════════════════════════
// MODO TURMA — JOGO DO DEBATE
// Firebase paths (dentro de votes/ para respeitar as regras):
//   votes/turma_CODE_debsession              { state, round, currentQ, sid, ts }
//   votes/turma_CODE_debate_r{R}_q{Q}/favor  { pushId: { text, ts, sid } }
//   votes/turma_CODE_debate_r{R}_q{Q}/contra { pushId: { text, ts, sid } }
// ════════════════════════════════════════════════════════════════

// Frases — 2 rondas com as mesmas 3 (só troca quem defende)
var DEBATE_STATEMENTS = [
  { theme: 'Educação',              text: 'Os exames nacionais devem ser obrigatórios.' },
  { theme: 'Tecnologia & Sociedade', text: 'As redes sociais deviam ser proibidas a menores de 16 anos.' },
];
var DEBATE_QUESTIONS_PER_ROUND = 2;
var DEBATE_TOTAL_ROUNDS        = 1;

// Estado interno do debate
var debateRound            = 0;
var debateCurrentQ         = 0;
var debateArgListeners     = [];
var debateSessionListener  = null;
var debateParticipantsRef  = null;
var debateAlunoSaw         = false;
var debateSessionSid       = null;
var debateCloseTimer       = null;

var alunoDebateTeam = null;
var alunoDebateId   = null;

// sessionStorage local (equipa + argumentos do aluno)
var DEBATE_LOCAL_KEY = 'wethink_debate_v';
var debateLocal = {};
try { debateLocal = JSON.parse(sessionStorage.getItem(DEBATE_LOCAL_KEY) || '{}'); } catch(e) {}
function saveDebateLocal() {
  try { sessionStorage.setItem(DEBATE_LOCAL_KEY, JSON.stringify(debateLocal)); } catch(e) {}
}

// ── Paths ──────────────────────────────────────────────────────────
function debateSessionPath(code)         { return 'votes/turma_' + code + '_debsession'; }
function debateArgPath(code, round, idx) { return 'votes/turma_' + code + '_debate_r' + round + '_q' + idx; }

function debateStatementFor(round, idx) {
  // Mesmas 3 frases em ambas as rondas — só o lado que defende troca.
  return DEBATE_STATEMENTS[idx % DEBATE_STATEMENTS.length];
}

// Equipa efectiva do aluno (inverte em rondas ímpares)
function alunoEffectiveTeam() {
  if (!alunoDebateTeam) return null;
  return (debateRound % 2 === 0)
    ? alunoDebateTeam
    : (alunoDebateTeam === 'favor' ? 'contra' : 'favor');
}

// ─────────────────────────── PROFESSOR ───────────────────────────
function openDebateScreen() {
  closeTurmaModal();
  turmaRole       = 'professor';
  turmaActiveCode = TURMA_CODE;
  debateRound     = 0;
  debateCurrentQ  = 0;

  // Cancela limpeza pendente de sessão anterior para não apagar a nova.
  if (debateCloseTimer) { clearTimeout(debateCloseTimer); debateCloseTimer = null; }

  // Novo sid — alunos detectam nova sessão e limpam estado local.
  debateSessionSid = 's_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

  document.getElementById('debateCodeVal').textContent    = TURMA_CODE;
  document.getElementById('debateLobbyCode').textContent  = TURMA_CODE;
  document.getElementById('debateLobbyCount').textContent = '0';
  document.getElementById('debateQTotal').textContent     = DEBATE_QUESTIONS_PER_ROUND;
  document.getElementById('debateLobby').style.display            = '';
  document.getElementById('debateGameArea').style.display         = 'none';
  document.getElementById('debateResultsArea').style.display      = 'none';
  document.getElementById('debateFooter').style.display           = 'none';
  document.getElementById('debateParticipants').style.display     = 'none';
  document.getElementById('debateSwapOverlay').classList.remove('open', 'swapping');

  if (typeof firebaseReady !== 'undefined' && firebaseReady && typeof db !== 'undefined' && db) {
    debateWipeAllArgs(TURMA_CODE).then(function () {
      db.ref(debateSessionPath(TURMA_CODE))
        .set({ state: 'waiting', round: 0, currentQ: 0, sid: debateSessionSid, ts: Date.now() });
    });
  }

  watchDebateParticipants(TURMA_CODE);
  document.getElementById('debateScreen').classList.add('open');
  document.body.style.overflow = 'hidden';
  document.addEventListener('keydown', debateKeyNav);
}

function debateWipeAllArgs(code) {
  if (typeof firebaseReady === 'undefined' || !firebaseReady || !db) return Promise.resolve();
  var ops = [];
  for (var r = 0; r < DEBATE_TOTAL_ROUNDS; r++) {
    for (var i = 0; i < DEBATE_QUESTIONS_PER_ROUND; i++) {
      ops.push(db.ref(debateArgPath(code, r, i)).remove());
    }
  }
  return Promise.all(ops);
}

function startDebateSession() {
  debateRound    = 0;
  debateCurrentQ = 0;
  document.getElementById('debateLobby').style.display        = 'none';
  document.getElementById('debateGameArea').style.display     = 'flex';
  document.getElementById('debateFooter').style.display       = 'flex';
  document.getElementById('debateParticipants').style.display = 'flex';

  if (typeof firebaseReady !== 'undefined' && firebaseReady && db) {
    db.ref(debateSessionPath(turmaActiveCode))
      .set({ state: 'active', round: 0, currentQ: 0, sid: debateSessionSid, ts: Date.now() });
  }
  debateRenderQuestion();
}

function closeDebateScreen() {
  document.getElementById('debateScreen').classList.remove('open');
  document.getElementById('debateSwapOverlay').classList.remove('open', 'swapping');
  document.getElementById('debateResultsArea').style.display = 'none';
  document.body.style.overflow = '';
  document.removeEventListener('keydown', debateKeyNav);
  stopDebateArgListeners();
  stopWatchDebateParticipants();

  if (typeof firebaseReady !== 'undefined' && firebaseReady && db && turmaActiveCode) {
    var code      = turmaActiveCode;
    var endedSid  = debateSessionSid;
    db.ref(debateSessionPath(code))
      .set({ state: 'ended', sid: endedSid, ts: Date.now() }, function () {
        if (debateCloseTimer) clearTimeout(debateCloseTimer);
        debateCloseTimer = setTimeout(function () {
          debateCloseTimer = null;
          debateWipeAllArgs(code).then(function () {
            // Só remove o nó se ainda for desta sessão (não foi reaberta).
            db.ref(debateSessionPath(code)).transaction(function (cur) {
              if (!cur) return cur;
              if (cur.sid === endedSid && cur.state === 'ended') return null;
              return; // abort — nova sessão entretanto
            });
          });
        }, 3500);
      });
  }
  turmaRole = null; turmaActiveCode = null;
}

function debateKeyNav(e) {
  if (e.key === 'ArrowRight') debateNavigate(1);
  if (e.key === 'ArrowLeft')  debateNavigate(-1);
}

function debateNavigate(dir) {
  var next = debateCurrentQ + dir;
  if (dir === -1 && next < 0) return;
  if (dir === 1 && next >= DEBATE_QUESTIONS_PER_ROUND) {
    if (debateRound >= DEBATE_TOTAL_ROUNDS - 1) { debateEndSession(); return; }
    debateTriggerSwap();
    return;
  }
  debateCurrentQ = next;
  if (typeof firebaseReady !== 'undefined' && firebaseReady && db) {
    db.ref(debateSessionPath(turmaActiveCode))
      .set({ state: 'active', round: debateRound, currentQ: debateCurrentQ, sid: debateSessionSid, ts: Date.now() });
  }
  debateRenderQuestion();
}

function debateTriggerSwap() {
  if (typeof firebaseReady !== 'undefined' && firebaseReady && db) {
    db.ref(debateSessionPath(turmaActiveCode))
      .set({ state: 'swap', round: debateRound, currentQ: debateCurrentQ, sid: debateSessionSid, ts: Date.now() });
  }
  debatePlaySwapAnimation(function () {
    debateRound    = debateRound + 1;
    debateCurrentQ = 0;
    if (typeof firebaseReady !== 'undefined' && firebaseReady && db) {
      db.ref(debateSessionPath(turmaActiveCode))
        .set({ state: 'active', round: debateRound, currentQ: 0, sid: debateSessionSid, ts: Date.now() });
    }
    debateRenderQuestion();
  });
}

function debatePlaySwapAnimation(onComplete) {
  var ov = document.getElementById('debateSwapOverlay');
  ov.classList.remove('swapping');
  ov.classList.add('open');
  setTimeout(function () { ov.classList.add('swapping'); }, 450);
  setTimeout(function () {
    ov.classList.remove('open');
    setTimeout(function () {
      ov.classList.remove('swapping');
      if (onComplete) onComplete();
    }, 500);
  }, 3400);
}

function debateEndSession() {
  if (!confirm('Terminar o jogo do debate?')) return;
  // Notify alunos that the session is over
  if (typeof firebaseReady !== 'undefined' && firebaseReady && db && turmaActiveCode) {
    db.ref(debateSessionPath(turmaActiveCode))
      .set({ state: 'ended', sid: debateSessionSid, ts: Date.now() });
  }
  debateShowResults();
}

function debateShowResults() {
  // Hide game controls
  document.getElementById('debateGameArea').style.display = 'none';
  document.getElementById('debateFooter').style.display   = 'none';
  stopDebateArgListeners();

  // Show results panel
  var resultsArea = document.getElementById('debateResultsArea');
  resultsArea.style.cssText = 'display:flex;flex:1;flex-direction:column;min-height:0;';

  // Fill in statement context
  var q = debateStatementFor(0, 0);
  var themeEl = document.getElementById('debateResultsThemeTag');
  var stmtEl  = document.getElementById('debateResultsStatement');
  if (themeEl) themeEl.textContent = q.theme;
  if (stmtEl)  stmtEl.textContent  = q.text;

  // Reset column UI
  var favorList  = document.getElementById('debateResultsFavorList');
  var contraList = document.getElementById('debateResultsContraList');
  favorList.innerHTML  = '<div class="debate-col-empty">A carregar…</div>';
  contraList.innerHTML = '<div class="debate-col-empty">A carregar…</div>';
  document.getElementById('debateResultsFavorCount').textContent  = '0';
  document.getElementById('debateResultsContraCount').textContent = '0';

  var code       = turmaActiveCode;
  var favorArgs  = [];
  var contraArgs = [];
  var pending    = DEBATE_TOTAL_ROUNDS * DEBATE_QUESTIONS_PER_ROUND * 2; // favor + contra per slot

  function renderDone() {
    pending--;
    if (pending > 0) return;

    if (favorArgs.length) {
      favorList.innerHTML = '';
      favorArgs.forEach(function (t) {
        var el = document.createElement('div');
        el.className   = 'debate-arg';
        el.textContent = t;
        favorList.appendChild(el);
      });
      document.getElementById('debateResultsFavorCount').textContent = favorArgs.length;
    } else {
      favorList.innerHTML = '<div class="debate-col-empty">Nenhum argumento.</div>';
    }

    if (contraArgs.length) {
      contraList.innerHTML = '';
      contraArgs.forEach(function (t) {
        var el = document.createElement('div');
        el.className   = 'debate-arg';
        el.textContent = t;
        contraList.appendChild(el);
      });
      document.getElementById('debateResultsContraCount').textContent = contraArgs.length;
    } else {
      contraList.innerHTML = '<div class="debate-col-empty">Nenhum argumento.</div>';
    }
  }

  if (typeof firebaseReady !== 'undefined' && firebaseReady && db) {
    for (var r = 0; r < DEBATE_TOTAL_ROUNDS; r++) {
      for (var qi = 0; qi < DEBATE_QUESTIONS_PER_ROUND; qi++) {
        (function (base) {
          db.ref(base + '/favor').once('value', function (snap) {
            var val = snap.val();
            if (val) Object.keys(val).forEach(function (k) {
              if (val[k] && val[k].text) favorArgs.push(val[k].text);
            });
            renderDone();
          });
          db.ref(base + '/contra').once('value', function (snap) {
            var val = snap.val();
            if (val) Object.keys(val).forEach(function (k) {
              if (val[k] && val[k].text) contraArgs.push(val[k].text);
            });
            renderDone();
          });
        })(debateArgPath(code, r, qi));
      }
    }
  } else {
    favorList.innerHTML  = '<div class="debate-col-empty">Sem ligação Firebase.</div>';
    contraList.innerHTML = '<div class="debate-col-empty">Sem ligação Firebase.</div>';
  }
}

function debateRenderQuestion() {
  var q = debateStatementFor(debateRound, debateCurrentQ);
  document.getElementById('debateThemeTag').textContent  = q.theme;
  document.getElementById('debateStatement').textContent = q.text;
  document.getElementById('debateQCurrent').textContent  = debateCurrentQ + 1;
  document.getElementById('debateRoundTag').textContent  =
    'Ronda ' + (debateRound + 1) + ' de ' + DEBATE_TOTAL_ROUNDS;

  document.getElementById('debateBtnPrev').disabled = (debateCurrentQ === 0);
  var label = document.getElementById('debateBtnNextLabel');
  if (debateCurrentQ === DEBATE_QUESTIONS_PER_ROUND - 1) {
    label.textContent = (debateRound >= DEBATE_TOTAL_ROUNDS - 1) ? 'Terminar jogo' : 'Seguinte';
  } else {
    label.textContent = 'Seguinte';
  }
  clearDebateColumns();
  startDebateArgListeners(turmaActiveCode, debateRound, debateCurrentQ);
}

function clearDebateColumns() {
  var f = document.getElementById('debateFavorList');
  var c = document.getElementById('debateContraList');
  f.innerHTML = '<div class="debate-col-empty">A aguardar argumentos…</div>';
  c.innerHTML = '<div class="debate-col-empty">A aguardar argumentos…</div>';
  document.getElementById('debateFavorCount').textContent  = '0';
  document.getElementById('debateContraCount').textContent = '0';
}

function startDebateArgListeners(code, round, idx) {
  stopDebateArgListeners();
  if (typeof firebaseReady === 'undefined' || !firebaseReady || !db) return;
  var base      = db.ref(debateArgPath(code, round, idx));
  var favorRef  = base.child('favor');
  var contraRef = base.child('contra');

  function attach(ref, containerId, countId) {
    var handler = function (snap) {
      var val = snap.val();
      if (!val || !val.text) return;
      var list = document.getElementById(containerId);
      if (!list) return;
      var empty = list.querySelector('.debate-col-empty');
      if (empty) empty.remove();
      var el = document.createElement('div');
      el.className   = 'debate-arg';
      el.textContent = val.text;
      list.appendChild(el);
      list.scrollTop = list.scrollHeight;
      var cntEl = document.getElementById(countId);
      cntEl.textContent = (parseInt(cntEl.textContent || '0') + 1);
    };
    ref.on('child_added', handler);
    debateArgListeners.push({ ref: ref, handler: handler, event: 'child_added' });
  }
  attach(favorRef,  'debateFavorList',  'debateFavorCount');
  attach(contraRef, 'debateContraList', 'debateContraCount');
}

function stopDebateArgListeners() {
  debateArgListeners.forEach(function (l) {
    try { l.ref.off(l.event, l.handler); } catch(e) {}
  });
  debateArgListeners = [];
}

function watchDebateParticipants(code) {
  if (typeof firebaseReady === 'undefined' || !firebaseReady || !db) return;
  stopWatchDebateParticipants();
  debateParticipantsRef = db.ref(turmaPresPath(code));
  debateParticipantsRef.on('value', function (snap) {
    var count   = snap.numChildren();
    var lobbyEl = document.getElementById('debateLobbyCount');
    var numEl   = document.getElementById('debateParticipantsNum');
    if (lobbyEl) lobbyEl.textContent = count;
    if (numEl)   numEl.textContent   = count;
  });
}

function stopWatchDebateParticipants() {
  if (debateParticipantsRef) { debateParticipantsRef.off(); debateParticipantsRef = null; }
}

// ─────────────────────────── ALUNO ───────────────────────────────
function debateResetAlunoLocal(code) {
  alunoDebateTeam = null;
  delete debateLocal['team_' + code];
  Object.keys(debateLocal).forEach(function (k) {
    if (k.indexOf('myargs_' + code + '_') === 0) delete debateLocal[k];
  });
  saveDebateLocal();
  var myArgs = document.getElementById('alunoDebateMyArgs');
  if (myArgs) myArgs.innerHTML = '';
  var myList = document.getElementById('alunoDebateMyList');
  if (myList) myList.style.display = 'none';
  var inp = document.getElementById('alunoDebateInput');
  if (inp) inp.value = '';
  var cnt = document.getElementById('alunoDebateInputCount');
  if (cnt) cnt.textContent = '0';
}

function listenDebateSession(code) {
  if (typeof firebaseReady === 'undefined' || !firebaseReady || !db) return;
  // Fix 3: guarda dupla — garante que nunca há listeners acumulados.
  stopListenDebateSession();
  var ref     = db.ref(debateSessionPath(code));
  var handler = function (snap) {
    var data = snap.val();
    window._wt.debateSess = data;   // Fix 4: namespace em vez de window.__debateSess

    // Nova sessão detectada pelo sid → limpa estado local do aluno.
    var lastSidKey = 'lastSid_' + code;
    if (data && data.sid && data.sid !== debateLocal[lastSidKey]) {
      debateResetAlunoLocal(code);
      debateLocal[lastSidKey] = data.sid;
      saveDebateLocal();
    }

    // Sessão terminada
    if (!data || data.state === 'ended') {
      var wasPlaying = debateAlunoSaw;
      debateAlunoSaw         = false;
      window._wt.debateSess  = null;
      document.getElementById('alunoDebate').classList.remove('visible');
      document.getElementById('debateSwapOverlay').classList.remove('open', 'swapping');
      debateResetAlunoLocal(code);
      if (data && data.sid) { debateLocal[lastSidKey] = data.sid; saveDebateLocal(); }
      if (wasPlaying && typeof alunoShowGoodbye === 'function') alunoShowGoodbye();
      return;
    }

    // Esconder UI do quiz enquanto o debate está activo
    document.getElementById('alunoCard').classList.remove('visible');
    document.getElementById('alunoGoodbye').classList.remove('visible');

    if (data.state === 'waiting') {
      document.getElementById('alunoWaiting').style.display = '';
      document.getElementById('alunoDebate').classList.remove('visible');
      return;
    }

    if (data.state === 'swap') {
      debateAlunoSaw = true;
      document.getElementById('alunoWaiting').style.display = 'none';
      document.getElementById('alunoDebate').classList.add('visible');
      document.getElementById('alunoTeamSelect').style.display = 'none';
      document.getElementById('alunoDebateCard').classList.remove('visible');
      document.getElementById('alunoDebateSwap').style.display = '';
      var ov = document.getElementById('debateSwapOverlay');
      ov.classList.remove('swapping');
      ov.classList.add('open');
      setTimeout(function () { ov.classList.add('swapping'); }, 450);
      setTimeout(function () {
        ov.classList.remove('open');
        setTimeout(function () { ov.classList.remove('swapping'); }, 500);
      }, 3400);
      return;
    }

    // active
    debateAlunoSaw = true;
    debateRound    = data.round    || 0;
    debateCurrentQ = data.currentQ || 0;
    alunoEnterDebate(code);
  };
  ref.on('value', handler);
  debateSessionListener = { ref: ref, handler: handler };
}

function stopListenDebateSession() {
  if (debateSessionListener) {
    try { debateSessionListener.ref.off('value', debateSessionListener.handler); } catch(e) {}
    debateSessionListener = null;
  }
  window._wt.debateSess = null;
}

function alunoEnterDebate(code) {
  if (!alunoDebateId) {
    alunoDebateId   = debateLocal.sid || ('s_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5));
    debateLocal.sid = alunoDebateId;
    saveDebateLocal();
  }
  alunoDebateTeam = debateLocal['team_' + code] || alunoDebateTeam || null;

  document.getElementById('alunoWaiting').style.display = 'none';
  document.getElementById('alunoDebate').classList.add('visible');
  document.getElementById('alunoDebateSwap').style.display = 'none';

  if (!alunoDebateTeam) {
    document.getElementById('alunoTeamSelect').style.display = '';
    document.getElementById('alunoDebateCard').classList.remove('visible');
  } else {
    document.getElementById('alunoTeamSelect').style.display = 'none';
    alunoShowDebateQuestion();
  }
}

function alunoPickDebateTeam(team) {
  alunoDebateTeam = team;
  debateLocal['team_' + turmaActiveCode] = team;
  saveDebateLocal();
  document.getElementById('alunoTeamSelect').style.display = 'none';
  var ds = window._wt.debateSess;
  if (ds && ds.state === 'active') {
    debateRound    = ds.round    || 0;
    debateCurrentQ = ds.currentQ || 0;
    alunoShowDebateQuestion();
  } else if (ds && ds.state === 'swap') {
    document.getElementById('alunoDebateSwap').style.display = '';
  } else {
    document.getElementById('alunoWaiting').style.display = '';
  }
}

function alunoShowDebateQuestion() {
  var q    = debateStatementFor(debateRound, debateCurrentQ);
  var team = alunoEffectiveTeam();
  if (!team) {
    document.getElementById('alunoTeamSelect').style.display = '';
    document.getElementById('alunoDebateCard').classList.remove('visible');
    return;
  }
  var card = document.getElementById('alunoDebateCard');

  document.getElementById('alunoDebateRound').textContent =
    'Ronda ' + (debateRound + 1) + ' · Frase ' + (debateCurrentQ + 1) + ' de ' + DEBATE_QUESTIONS_PER_ROUND;

  var badge = document.getElementById('alunoDebateTeamBadge');
  badge.classList.remove('favor', 'contra');
  badge.classList.add(team);
  badge.textContent = team === 'favor' ? 'A Favor' : 'Contra';

  document.getElementById('alunoDebateTheme').textContent     = q.theme;
  document.getElementById('alunoDebateStatement').textContent = q.text;
  document.getElementById('alunoDebatePrompt').textContent    =
    team === 'favor'
      ? 'Escreve um argumento que defenda esta frase.'
      : 'Escreve um argumento que conteste esta frase.';

  document.getElementById('alunoDebateInput').value          = '';
  document.getElementById('alunoDebateInputCount').textContent = '0';
  var sendBtn = document.getElementById('alunoDebateSend');
  sendBtn.disabled = false;
  sendBtn.classList.toggle('contra', team === 'contra');

  card.classList.remove('team-favor', 'team-contra');
  card.classList.add('team-' + team);

  var myArgs   = document.getElementById('alunoDebateMyArgs');
  myArgs.innerHTML = '';
  document.getElementById('alunoDebateMyList').style.display = 'none';
  var saved = debateLocal[debateMyListKey()] || [];
  saved.forEach(function (t) { appendMyArgument(t); });
  if (saved.length) document.getElementById('alunoDebateMyList').style.display = '';

  card.classList.add('visible');
  document.getElementById('alunoDebateSwap').style.display = 'none';
}

function debateMyListKey() {
  return 'myargs_' + turmaActiveCode + '_r' + debateRound + '_q' + debateCurrentQ;
}

function appendMyArgument(text) {
  var container = document.getElementById('alunoDebateMyArgs');
  var el        = document.createElement('div');
  el.className   = 'aluno-debate-myarg';
  el.textContent = text;
  container.appendChild(el);
  document.getElementById('alunoDebateMyList').style.display = '';
}

function alunoDebateUpdateCount() {
  var v = document.getElementById('alunoDebateInput').value;
  document.getElementById('alunoDebateInputCount').textContent = v.length;
}

function alunoSubmitArgument() {
  var inp  = document.getElementById('alunoDebateInput');
  var text = (inp.value || '').trim();
  if (!text) return;
  var team = alunoEffectiveTeam();
  if (!team || !turmaActiveCode) return;

  var sendBtn = document.getElementById('alunoDebateSend');
  sendBtn.disabled = true;

  var finish = function (success) {
    sendBtn.disabled = false;
    if (!success) return;
    var key = debateMyListKey();
    var arr = debateLocal[key] || [];
    arr.push(text);
    debateLocal[key] = arr;
    saveDebateLocal();
    appendMyArgument(text);
    inp.value = '';
    alunoDebateUpdateCount();
  };

  if (typeof firebaseReady !== 'undefined' && firebaseReady && db) {
    var ref = db.ref(debateArgPath(turmaActiveCode, debateRound, debateCurrentQ) + '/' + team).push();
    ref.set({ text: text, ts: Date.now(), sid: alunoDebateId }, function (err) {
      finish(!err);
    });
  } else {
    finish(true); // offline fallback
  }
}

// ── Aluno: escolhe jogo (Intuição ou Debate) ──────────────────────
function alunoPickGame(game) {
  var code = turmaActiveCode;
  if (!code) return;
  document.getElementById('alunoGamepick').classList.remove('visible');
  document.getElementById('alunoWaiting').style.display = '';

  if (game === 'debate') {
    listenDebateSession(code);
  } else {
    if (typeof startTurmaListeners  === 'function') startTurmaListeners(code);
    if (typeof listenTurmaCurrentQ  === 'function') listenTurmaCurrentQ(code);
  }
}
