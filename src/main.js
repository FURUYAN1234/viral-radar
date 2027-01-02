import { connectFuruMcp, mcpAppError } from './mcp-connection.js';
import { createAiOperationManager } from './lib/aiOperation.js';
import { newEvidenceOnly, rememberCreativeReport } from './lib/searchHistory.js';
import './styles.css';
import { CATEGORIES } from './lib/categories.js';
import { copyTextToClipboard } from './lib/clipboard.js';
import { DOCX_MIME, docxFileName, toDocxArrayBuffer } from './lib/docxExporter.js';
import { fromJson, toJson, toMarkdown } from './lib/exporters.js';
import { exportTimestamp } from './lib/fileNames.js';
import { downloadReportFile, saveBytesWithDialog } from './lib/reportFileSave.js';
import {
  DEFAULT_OPENAI_MODEL_ID,
  OPENAI_MODEL_OPTIONS,
  OPENAI_MODEL_PRICE_SNAPSHOT_DATE,
  formatOpenAIModelPrice,
  getOpenAIModelOption,
  normalizeOpenAIModelId,
} from './lib/openaiModels.js';
import { buildPlanDraftPrompt, buildReport } from './lib/reportEngine.js';
import { getProviderStatus, runDraftSample, runPlanDesignGeneration, runProviderAnalysis, validateDraftSampleText } from './lib/providers.js';
import { buildTrendSearchUrl, searchTrendObservations } from './lib/publicTrendSearch.js';
import { loadSettingsFromStorage } from './lib/settings.js';
import { createXState, renderXPanel, canUseLocalApi } from './lib/xPanel.js';
import { xSearchOptions, applyXHistory } from './lib/xSearch.js';

const STORAGE_KEY = 'viral-radar-settings-v1';
const PROVIDER_PROXY = isStaticPagesRuntime() ? '' : '/api/provider-generate';
const ACTION_MESSAGE_TTL_MS = 3500;
const API_SAVE_BUSY_MS = 300;
const API_INPUT_AUTOFILL_CLEAR_MS = 250;
const APP_VERSION = '1.6.0';
const app = document.querySelector('#app');
let mcpCurrent;
let actionMessageTimer = null;
let actionMessageVersion = 0;
let reportImportVersion = 0;
let apiInputUserTouched = false;
const aiOperations = createAiOperationManager();
const initialSettings = loadSettings();
const initialProviderStatus = getProviderStatus(initialSettings);

const state = import.meta.hot?.data.runtimeState ?? {
  x: createXState(),
  openAiModelId: DEFAULT_OPENAI_MODEL_ID,
  openAiModelConfirmed: true,
  analysisStartConfirmed: false,
  providerAuthenticated: false,
  openAiModelRoute: {
    selected: DEFAULT_OPENAI_MODEL_ID,
    attemptedByPath: {},
    adoptedByPath: {},
  },
  selectedCategoryId: 'story-manga',
  timeWindow: '24h',
  audience: 'general',
  searchSeed: 0,
  variantSeed: 0,
  observations: null,
  historyByCategory: {},
  analysisSessionId: 0,
  providerRunSignature: null,
  providerSummary: null,
  actionMessage: null,
  planSamples: {},
  apiGateMessage: '',
  apiSaving: false,
  providerBusy: false,
  draftBusy: false,
  searchBusy: false,
  settings: initialSettings,
  apiKeyDraft: '',
  apiPanelOpen: !initialProviderStatus.provider.connected,
  report: null,
  reportFromFile: false,
  fileDialogBusy: false,
};

if (import.meta.hot?.data.runtimeState) {
  render();
} else {
  state.observations = [];
  state.report = createReport();
  bootstrapApp();
}
const disconnectMcp = connectFuruMcp({
  appId: 'viral-radar',
  readiness: isApiReady,
  async execute(operation, { category }) {
    if (operation !== 'generate_brief') throw mcpAppError('OUTPUT_INVALID');
    if (!isApiReady()) throw mcpAppError('API_REQUIRED');
    if (isUiWorking()) throw mcpAppError('APP_BUSY');
    if (category && !CATEGORIES.some(entry => entry.id === category)) throw mcpAppError('OUTPUT_INVALID');
    const stop = new AbortController();
    mcpCurrent = stop;
    try {
      if (category) await selectCategory(category, { runProvider: false, signal: stop.signal });
      else await refreshTrendObservations({ signal: stop.signal });
      stop.signal.throwIfAborted();
      if (!hasLiveObservations()) throw mcpAppError('NO_LIVE_SOURCES');
      const status = await runProviderDeepening();
      stop.signal.throwIfAborted();
      if (!status?.complete || !isApiReady()) throw mcpAppError('OUTPUT_INVALID');
      const report = state.report;
      return {
        title: report.category.label,
        reportMarkdown: toMarkdown(report),
        planPrompts: report.creativePlans.filter(plan => plan.aiDesign?.status === 'done').map(plan => ({
          id: plan.id,
          title: plan.titleCandidates[0],
          prompt: plan.aiDraftPrompt,
        })),
      };
    } finally {
      mcpCurrent = undefined;
    }
  },
  stop: stopCurrentWork,
});

if (import.meta.hot) {
  import.meta.hot.accept();
  import.meta.hot.dispose(disconnectMcp);
  import.meta.hot.dispose(data => {
    if (actionMessageTimer) clearTimeout(actionMessageTimer);
    data.runtimeState = state;
  });
}

function bootstrapApp() {
  const providerStatus = currentProviderStatus();
  state.apiPanelOpen = !providerStatus.provider.connected;
  render();
  if (!isApiReady()) {
    if (!providerStatus.provider.connected) focusApiInputSoon();
    return;
  }
  refreshTrendObservations({ runProvider: true });
}

function loadSettings() {
  forgetPersistedSettings();
  return loadSettingsFromStorage(null);
}

function forgetPersistedSettings() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore private browsing or storage access failures; the runtime key still stays in memory only.
  }
}

function clearActionMessage() {
  actionMessageVersion += 1;
  if (actionMessageTimer) {
    clearTimeout(actionMessageTimer);
    actionMessageTimer = null;
  }
  state.actionMessage = null;
}

function showActionMessage(message) {
  actionMessageVersion += 1;
  state.actionMessage = message;
  if (actionMessageTimer) clearTimeout(actionMessageTimer);
  const currentVersion = actionMessageVersion;
  actionMessageTimer = window.setTimeout(() => {
    if (currentVersion !== actionMessageVersion) return;
    state.actionMessage = null;
    actionMessageTimer = null;
    render();
  }, ACTION_MESSAGE_TTL_MS);
}

function isApiWorking() {
  return state.apiSaving || state.providerBusy || state.draftBusy;
}

function isUiWorking() {
  return isApiWorking() || state.searchBusy || state.x.busy;
}

function isApiReady() {
  const status = currentProviderStatus();
  return isProviderConfigured(status) && state.analysisStartConfirmed;
}

function providerKeyStatusLabel() {
  return state.providerAuthenticated ? '認証済み' : '設定済み・認証未確認';
}

function hasReadableReport() {
  return Boolean(state.reportFromFile) || isApiReady();
}

function isProviderConfigured(status = currentProviderStatus()) {
  return status.provider.connected && (status.mode !== 'openai' || state.openAiModelConfirmed);
}

function currentProviderStatus(settings = state.settings) {
  return getProviderStatus({ ...settings, openaiModelId: state.openAiModelId });
}

function hasLiveObservations() {
  return Array.isArray(state.observations) && state.observations.length > 0;
}

function focusApiInputSoon() {
  window.requestAnimationFrame(() => {
    const input = document.querySelector('#api-key');
    if (!input) return;
    input.focus();
    clearRestoredApiInput(input);
  });
  window.setTimeout(() => clearRestoredApiInput(), API_INPUT_AUTOFILL_CLEAR_MS);
}

function clearRestoredApiInput(input = document.querySelector('#api-key')) {
  if (!input || apiInputUserTouched || state.apiKeyDraft) return;
  input.value = '';
}

function wait(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function createReport() {
  return { ...buildReport({
    categoryId: state.selectedCategoryId,
    timeWindow: state.timeWindow,
    audience: state.audience,
    observations: state.observations ?? [],
    providerMode: getReportProviderMode(currentProviderStatus().mode),
    variantSeed: state.variantSeed,
  }), previousPlans: state.historyByCategory[state.selectedCategoryId]?.plans ?? [] };
}

function resetAnalysisSessionForApiChange() {
  state.analysisSessionId += 1;
  state.searchSeed = 0;
  state.variantSeed = 0;
  state.providerRunSignature = null;
  state.providerSummary = null;
  state.observations = [];
  if (!state.reportFromFile) {
    state.planSamples = {};
    state.report = createReport();
  }
  resetOpenAiModelRoute();
}

function resetAnalysisSessionForModelChange() {
  state.analysisSessionId += 1;
  state.providerRunSignature = null;
  state.providerSummary = null;
  if (!state.reportFromFile) {
    state.planSamples = {};
    state.report = createReport();
  }
  resetOpenAiModelRoute();
  clearActionMessage();
}

function resetOpenAiModelRoute() {
  state.openAiModelRoute = {
    selected: state.openAiModelConfirmed ? state.openAiModelId : '',
    attemptedByPath: {},
    adoptedByPath: {},
  };
}

function currentProviderRunSignature(providerStatus) {
  const report = state.report;
  const cluster = report.trendClusters[0];
  return [
    state.analysisSessionId,
    providerStatus.mode,
    state.openAiModelId,
    providerStatus.provider.model,
    report.category.id,
    report.timeWindow,
    report.audience,
    state.searchSeed,
    state.variantSeed,
    cluster.label,
    latestObservationTimestamp(report),
  ].join('|');
}

function render() {
  const pendingXToken = document.querySelector('#x-token')?.value || '';
  const providerStatus = currentProviderStatus();
  const draftStatus = currentProviderStatus({ apiKey: state.apiKeyDraft });
  const providerLabel = providerStatus.provider.label;
  const showApiPanel = !isApiReady() || state.apiPanelOpen;
  const apiWorking = isApiWorking();
  const uiWorking = isUiWorking();
  const isLocked = !isApiReady() || uiWorking;

  const report = state.report;
  const cluster = report.trendClusters[0];
  const selectedCategory = report.category;
  const dataTimestamp = latestObservationTimestamp(report);
  const disabled = disabledAttr(isLocked);
  const reportAvailable = hasReadableReport();
  const reportDisabled = disabledAttr(!reportAvailable || uiWorking || state.fileDialogBusy);
  const planState = planSectionState(report);

  const workspaceReady = providerStatus.provider.connected || aiOperations.state().active;
  document.body?.classList?.toggle?.('ai-workspace-ready', workspaceReady);
  app.innerHTML = `
    <button id="stop-ai" class="ai-emergency-stop" type="button" ${workspaceReady ? '' : 'hidden'} ${disabledAttr(!aiOperations.state().active)}>⏹ ${aiOperations.state().stopped ? 'AI通信を中断済み' : 'AI通信を強制切断'}</button>
    <main class="app-shell ${isLocked ? 'locked-shell' : ''} ${uiWorking ? 'busy-shell' : ''}">
      <header class="topbar">
        <div class="brand-block">
          <p class="eyebrow">物語トレンド設計</p>
          <div class="brand-title-row">
            <h1>物語バズメーカー</h1>
            <span class="version-badge" aria-label="アプリバージョン">v${APP_VERSION}</span>
          </div>
          <p class="lead">世間の動きと反応を分析し、漫画・物語の着想に。</p>
          <nav class="manual-links" aria-label="PDFガイド"><a href="./downloads/viral-radar-manual.pdf" target="_blank" rel="noopener noreferrer">操作マニュアル（PDF）</a><a href="./downloads/viral-radar-api-guide.pdf" target="_blank" rel="noopener noreferrer">API設定ガイド（PDF）</a></nav><p class="manual-help">別タブで開き、PDFビューアーから保存できます。</p>
        </div>
        <div class="header-api-block">
          <div class="status-strip" aria-label="API接続状態">
            <span class="${providerStatus.provider.connected && state.providerAuthenticated ? 'ok' : ''}">生成AI: ${escapeHtml(providerLabel)}${providerStatus.provider.connected ? ` ${providerKeyStatusLabel()}` : ''}</span>
            ${shouldUseLocalTrendApi() ? `<span>${state.x.mode === 'rss' ? 'Xは使わない' : 'Xを使う'}</span>` : ''}
            ${
              !showApiPanel
                ? `<button class="api-settings-button" id="api-settings" type="button" ${disabledAttr(uiWorking)}>${providerStatus.provider.connected ? 'APIキーを変更' : 'AI設定'}</button>`
                : ''
            }
          </div>
        </div>
        <div class="header-progress-slot">
          ${
            uiWorking
              ? renderAnalysisBusyBanner(report, providerStatus)
              : state.actionMessage
                ? renderActionMessage(state.actionMessage)
                : '<div class="header-separator" aria-hidden="true"></div>'
          }
        </div>
      </header>

      <section class="category-band" aria-label="カテゴリ選択">
        ${CATEGORIES.map((category) => `
          <button class="category-button ${category.id === state.selectedCategoryId ? 'active' : ''}" type="button" data-category-id="${category.id}" title="${escapeAttr(category.description)}" aria-pressed="${category.id === state.selectedCategoryId}" ${disabledAttr(uiWorking)}>
            <strong>${category.label}</strong>
          </button>
        `).join('')}
      </section>
      <section class="settings-row" aria-label="分析条件">
        <label class="field-card">
          <span>公開Web/RSSの期間</span>
          <select id="time-window" ${disabledAttr(uiWorking)}>
            ${option('24h', '直近24時間', state.timeWindow)}
            ${option('7d', '直近7日', state.timeWindow)}
            ${option('30d', '直近30日', state.timeWindow)}
          </select>
        </label>
        <label class="field-card">
          <span>想定読者</span>
          <select id="audience" ${disabledAttr(uiWorking)}>
            ${option('general', '一般向け', state.audience)}
            ${option('working-adults', '社会人向け', state.audience)}
            ${option('youth', '若年層向け', state.audience)}
            ${option('creator', '制作者向け', state.audience)}
            ${option('web-fiction', 'Web小説読者向け', state.audience)}
          </select>
        </label>
      </section>

      ${showApiPanel ? renderApiConnectPanel(draftStatus, uiWorking) : ''}
      ${renderXPanel(state.x, { local: shouldUseLocalTrendApi(), busy: uiWorking, categoryId: state.selectedCategoryId, searchSeed:state.searchSeed })}
      ${!isApiReady() ? `<section class="api-start-panel">${renderApiStartGate(providerStatus)}</section>` : ''}

      <section class="action-row" aria-label="操作">
        <button class="secondary-action" id="run-provider" type="button" ${disabled}>AI分析サマリーを更新</button>
        <button class="secondary-action" id="import-json" type="button" ${disabledAttr(uiWorking || state.fileDialogBusy)}>JSON読み込み</button>
        <input id="json-file-input" class="visually-hidden" type="file" accept="application/json,.json" />
        <button class="secondary-action" id="copy-markdown" type="button" ${reportDisabled}>レポートをコピー</button>
        <button class="secondary-action" id="download-docx" type="button" ${reportDisabled}>資料DOCX保存</button>
        <button class="secondary-action" id="download-json" type="button" ${reportDisabled}>JSON保存</button>
      </section>
      ${reportAvailable ? `
        <details class="report-save-options">
          <summary>保存先を選ぶ</summary>
          <div class="action-row">
            <button class="secondary-action" id="save-docx-as" type="button" ${reportDisabled}>資料DOCXの保存先を選ぶ</button>
            <button class="secondary-action" id="save-json-as" type="button" ${reportDisabled}>JSONの保存先を選ぶ</button>
          </div>
        </details>
        <p class="report-download-note">通常の保存先はブラウザーのダウンロード設定に従います。</p>
      ` : ''}

      ${
        !reportAvailable
          ? ''
          : `<div class="${uiWorking ? 'is-disabled' : ''}" ${uiWorking ? 'aria-disabled="true"' : ''}>
      ${renderResearchReceipt(report)}
      ${state.providerSummary && !uiWorking ? renderProviderSummary(state.providerSummary, dataTimestamp) : ''}
      <section class="plan-section" aria-label="${escapeAttr(planState.label)}">
        <div class="plan-toolbar">
          <div class="section-heading">
            ${renderDataLabel(planState.label, dataTimestamp)}
            <h2>${escapeHtml(planState.heading)}</h2>
            ${planState.description ? `<p>${escapeHtml(planState.description)}</p>` : ''}
          </div>
          <button class="secondary-action plan-refresh" id="suggest-more" type="button" ${disabled}>再検索して別根拠を出す</button>
        </div>
        <div class="plan-grid">
          ${report.creativePlans.map(renderCreativePlan).join('')}
        </div>
      </section>
      <details class="research-details panel"><summary>分析根拠・取得指標・制作メモを確認</summary>
      ${renderInsightDashboard(report)}


      <section class="report-layout" aria-live="polite">
        <aside class="panel summary-panel">
          ${renderDataLabel('取得根拠', dataTimestamp)}
          <h2>${escapeHtml(selectedCategory.label)}</h2>
          <p>${escapeHtml(selectedCategory.description)}</p>
          <div class="cluster-name">${escapeHtml(cluster.label)}</div>
          <h3>このカテゴリの取得根拠</h3>
          <div class="signal-list">${cluster.creatorSignals.map(renderCreatorSignal).join('')}</div>
          <h3>取得元</h3>
          <div class="tag-row">${cluster.sourceSignals.map((signal) => `<span>${escapeHtml(signal.label)}</span>`).join('')}</div>
          ${
            distinctSearchQueries(report).length
              ? `<h3>今回の検索クエリ</h3>
          <p class="query-note">再検索するとクエリと取得元が入れ替わり、別の取得結果から制作案を作り直します。</p>
          <div class="tag-row query-tags">${distinctSearchQueries(report).map((query) => `<span>${escapeHtml(query)}</span>`).join('')}</div>`
              : ''
          }
          <h3>前提と制約</h3>
          <ul class="tight-list">${report.limitations.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>
        </aside>

        <section class="analysis-column">
          <div class="panel">
            ${renderDataLabel('AI読み取り', dataTimestamp)}
            <h2>情報源ごとの読み取りと創作への応用</h2>
            <div class="evidence-list">
              ${report.evidenceCards.map(renderEvidenceCard).join('')}
            </div>
            <p class="category-insight">${escapeHtml(report.deepAnalysis.categoryInsight)}</p>
          </div>

          <div class="panel">
            ${renderDataLabel('制作判断', dataTimestamp)}
            <h2>媒体別の制作判断</h2>
            <div class="fit-grid">
              ${
                report.categoryFitCards.length
                  ? report.categoryFitCards.map(renderCategoryFitCard).join('')
                  : renderAiDesignPlaceholder('未生成')
              }
            </div>
          </div>
        </section>
      </section>

      ${renderBeginnerGuide(report, dataTimestamp)}
      </details>


      </div>
      `
      }
    </main>
  `;

  const xTokenInput = document.querySelector('#x-token');
  if (xTokenInput && pendingXToken) xTokenInput.value = pendingXToken;
  bindEvents(isLocked, showApiPanel);
  if (!providerStatus.provider.connected && showApiPanel) focusApiInputSoon();
}

function renderApiStartGate(providerStatus) {
  if (providerStatus.provider.connected && !state.analysisStartConfirmed) {
    return `
      <div class="api-start-gate" aria-live="polite">
        <p>取得元：${state.x.mode === 'rss' ? '公開Web/RSS（Xは使わない）' : '公開Web/RSS ＋ X（X API料金が別途発生）'}。生成AIが根拠を照合し、漫画・物語の企画を作ります。</p>
        <button class="primary-action" id="provider-start" type="button" ${disabledAttr(isUiWorking())}>情報収集・分析・企画作成を開始</button>
      </div>
    `;
  }
  return `
    <p class="query-note">キーを設定すると開始できます。提供元の認証は利用開始時に確認します。キーはメモリのみで保持し、保存ファイルには含めません。</p>
  `;
}

function renderOpenAiModelControl(providerStatus, uiWorking) {
  if (providerStatus.mode !== 'openai') return '';

  const selectedModel = getOpenAIModelOption(state.openAiModelId);

  return `
    <div class="openai-model-card" aria-label="OpenAIモデル設定">
      <label class="openai-model-control" for="openai-model-select">
        <span>OpenAIモデル</span>
        <select id="openai-model-select" ${disabledAttr(uiWorking)}>
          ${OPENAI_MODEL_OPTIONS.map(
            (model) =>
              `<option value="${escapeAttr(model.id)}" ${state.openAiModelConfirmed && model.id === state.openAiModelId ? 'selected' : ''}>${escapeHtml(model.label)}（${escapeHtml(model.description)}）</option>`,
          ).join('')}
        </select>
      </label>
      <details class="openai-model-details"><summary>モデルの料金・説明</summary>
        <strong>${escapeHtml(selectedModel.description)}</strong>
        <span class="openai-model-price">参考単価: ${escapeHtml(formatOpenAIModelPrice(selectedModel))}（${escapeHtml(selectedModel.priceSnapshotDate || OPENAI_MODEL_PRICE_SNAPSHOT_DATE)}時点）</span>
        <small class="openai-model-caveat">${escapeHtml(selectedModel.comparisonNote)}</small>
      </details>
    </div>
  `;
}

function renderApiConnectPanel(draftStatus, uiWorking) {
  const currentStatus = currentProviderStatus();
  const isConnected = currentStatus.provider.connected;
  const currentProviderLabel = currentStatus.provider.label;
  const draftKey = state.apiKeyDraft;
  const editingKey = !isConnected || state.apiPanelOpen;
  const draftProviderHint =
    draftStatus.mode === 'openai'
      ? 'OpenAI形式（未検証）'
      : draftStatus.mode === 'gemini'
        ? 'Gemini形式（未検証）'
        : draftKey.trim()
          ? '形式を判定できません'
          : '入力待ち';
  const connectDisabled = disabledAttr(uiWorking || !draftStatus.provider.connected);
  const inputDisabled = disabledAttr(uiWorking);

  return `
    <section class="api-connect-panel" aria-label="AI設定">
      <div class="api-connect-copy">
        <p class="panel-label api-panel-meta">
          <span>生成AI・企画と本文の作成に必要</span>
        </p>
        <h2>${isConnected ? '生成AIの設定' : '生成AIキーを設定'}</h2>
        <p>${
          isConnected
            ? `${escapeHtml(currentProviderLabel)}を使用。X APIとは別の料金です。`
            : 'OpenAI／Geminiのどちらかを使用。X APIはデータ取得専用で、文章は生成しません。'
        }</p>
        ${state.apiGateMessage ? `<p class="gate-warning">${escapeHtml(state.apiGateMessage)}</p>` : ''}
      </div>
      ${editingKey ? `
      <form class="api-connect-form" id="api-connect-form" autocomplete="off">
        <label for="api-key">生成AIのAPIキー（OpenAI / Gemini）</label>
        <div class="api-connect-row">
          <input id="api-key" name="viral-radar-runtime-api-key" type="password" value="${escapeAttr(draftKey)}" placeholder="OpenAI または Gemini のAPIキー" autocomplete="new-password" autocapitalize="off" spellcheck="false" data-lpignore="true" data-1p-ignore="true" data-bwignore="true" ${inputDisabled} />
          <button class="primary-action compact" id="connect-api" type="submit" ${connectDisabled}>${state.apiSaving ? '設定中' : 'キーを設定'}</button>
        </div>
        <small class="${draftStatus.provider.connected ? 'ok' : ''}">${escapeHtml(draftProviderHint)}</small>
        ${
          isConnected
            ? `<button class="secondary-action compact" id="close-api-settings" type="button" ${inputDisabled}>変更をキャンセル</button>`
            : ''
        }
      </form>
      ` : `<div class="api-connected-summary" aria-label="APIキーの状態">
        <label class="visually-hidden" for="connected-api-key">APIキー（設定済み）</label>
        <input id="connected-api-key" type="password" value="" placeholder="••••••••" disabled autocomplete="off" class="visually-hidden" />
        <span class="${state.providerAuthenticated ? 'ok' : ''}">${escapeHtml(currentProviderLabel)} ${providerKeyStatusLabel()}</span>
        <button class="secondary-action compact" id="api-settings" type="button" ${inputDisabled}>APIキーを変更</button>
      </div>`}
      ${renderOpenAiModelControl(currentStatus, uiWorking)}
    </section>
  `;
}

function bindEvents(isLocked = false, showApiPanel = false) {
  document.querySelector('#stop-ai')?.addEventListener('click', () => { stopCurrentWork(); });
  bindXControls();
  bindApiControls(showApiPanel);
  bindHeaderControls();
  document.querySelectorAll('[data-category-id]').forEach((button) => {
    button.addEventListener('click', () => {
      selectCategory(button.dataset.categoryId);
    });
  });
  for (const [id, field] of [['#time-window','timeWindow'],['#audience','audience']]) {
    document.querySelector(id)?.addEventListener('change', event => {
      if (isUiWorking()) return;
      state[field] = event.target.value;
      state.searchSeed = 0; state.variantSeed = 0;
      if (isApiReady()) refreshTrendObservations({ runProvider: true });
      else {
        if (!state.reportFromFile) state.report = createReport();
        render();
      }
    });
  }
  document.querySelector('#import-json').addEventListener('click', () => {
    if (isUiWorking() || state.fileDialogBusy) return;
    document.querySelector('#json-file-input').click();
  });
  document.querySelector('#json-file-input').addEventListener('change', importJson);
  if (!isLocked) {
    document.querySelector('#suggest-more').addEventListener('click', suggestMore);
    document.querySelector('#run-provider').addEventListener('click', runProviderDeepening);
    document.querySelectorAll('[data-generate-plan-id]').forEach((button) => {
      button.addEventListener('click', () => generatePlanSample(button.dataset.generatePlanId));
    });
  }
  if (!hasReadableReport() || isUiWorking()) return;
  document.querySelector('#copy-markdown').addEventListener('click', copyMarkdown);
  document.querySelector('#download-docx').addEventListener('click', () => saveExportFile('docx'));
  document.querySelector('#download-json').addEventListener('click', () => saveExportFile('json'));
  document.querySelector('#save-docx-as').addEventListener('click', () => saveExportFile('docx', { chooseDestination: true }));
  document.querySelector('#save-json-as').addEventListener('click', () => saveExportFile('json', { chooseDestination: true }));
  document.querySelectorAll('[data-copy-plan-id]').forEach((button) => {
    button.addEventListener('click', () => copyPlanPrompt(button.dataset.copyPlanId));
  });
  document.querySelectorAll('[data-copy-sample-id]').forEach((button) => {
    button.addEventListener('click', () => copyPlanSample(button.dataset.copySampleId));
  });
  document.querySelectorAll('[data-recheck-sample-id]').forEach(button => {
    button.addEventListener('click', () => recheckPlanSample(button.dataset.recheckSampleId));
  });
}

function selectCategory(nextCategoryId, { runProvider = true, signal } = {}) {
  if (isUiWorking()) return;
  const isSameCategory = nextCategoryId === state.selectedCategoryId;
  state.selectedCategoryId = nextCategoryId;
  state.searchSeed = isSameCategory ? state.searchSeed + 1 : 0;
  state.variantSeed = state.searchSeed;
  state.providerRunSignature = null;
  if (isApiReady()) return refreshTrendObservations({ runProvider, signal });
  if (!state.reportFromFile) state.report = createReport();
  render();
}

function bindHeaderControls() {
  const apiSettingsButton = document.querySelector('#api-settings');
  if (apiSettingsButton) apiSettingsButton.addEventListener('click', openApiSettings);
  const modelSelect = document.querySelector('#openai-model-select');
  if (modelSelect) modelSelect.addEventListener('change', handleOpenAiModelChange);
  const providerStartButton = document.querySelector('#provider-start');
  if (providerStartButton) providerStartButton.addEventListener('click', handleProviderStart);
}

function handleOpenAiModelChange(event) {
  if (isUiWorking()) return;
  const nextModelId = normalizeOpenAIModelId(event.target.value);
  const isFirstSelection = !state.openAiModelConfirmed;
  if (!isFirstSelection && nextModelId === state.openAiModelId) return;

  state.openAiModelId = nextModelId;
  state.openAiModelConfirmed = true;
  resetAnalysisSessionForModelChange();
  const selectedModel = getOpenAIModelOption(nextModelId);
  showActionMessage({
    summary: `OpenAIモデルを${selectedModel.label}に変更しました。`,
    risk_note: isFirstSelection
      ? 'モデル選択を確認しました。「情報収集・分析・企画作成を開始」ボタンを押すまで実行しません。'
      : '次のAPI分析・設計・参考文章生成から選択モデルを使います。',
    next_actions: [],
  });
  render();
}

function handleProviderStart() {
  if (isUiWorking() || !isProviderConfigured()) return;
  state.analysisStartConfirmed = true;
  state.apiPanelOpen = false;
  state.apiGateMessage = '';
  clearActionMessage();
  showActionMessage({
    summary: '情報収集・分析・企画作成を開始します。',
    risk_note: '選択済みのAPI設定を使います。',
    next_actions: [],
  });
  render();
  refreshTrendObservations({ runProvider: true });
}

function bindApiControls(showApiPanel = false) {
  if (!showApiPanel) return;
  const apiInput = document.querySelector('#api-key');
  const connectButton = document.querySelector('#connect-api');
  const connectForm = document.querySelector('#api-connect-form');
  const closeButton = document.querySelector('#close-api-settings');
  if (closeButton) closeButton.addEventListener('click', closeApiSettings);
  if (!apiInput || !connectButton) return;
  apiInput.addEventListener('input', (event) => {
    apiInputUserTouched = true;
    state.apiKeyDraft = event.target.value;
    state.apiGateMessage = '';
    render();
  });
  apiInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') connectApiKey();
  });
  connectButton.addEventListener('click', connectApiKey);
  if (connectForm) {
    connectForm.addEventListener('submit', (event) => {
      event.preventDefault();
      connectApiKey();
    });
  }
}

function openApiSettings() {
  if (isUiWorking()) return;
  state.apiPanelOpen = true;
  state.apiKeyDraft = '';
  state.apiGateMessage = '';
  apiInputUserTouched = false;
  clearActionMessage();
  render();
  focusApiInputSoon();
}

function closeApiSettings() {
  if (isUiWorking() || !currentProviderStatus().provider.connected) return;
  state.apiPanelOpen = false;
  state.apiKeyDraft = '';
  state.apiGateMessage = '';
  apiInputUserTouched = false;
  render();
}

async function connectApiKey() {
  if (isUiWorking()) return;
  const cleanKey = normalizeEnteredApiKey(state.apiKeyDraft);
  const providerStatus = currentProviderStatus({ apiKey: cleanKey });
  if (!providerStatus.provider.connected) {
    state.apiGateMessage = 'APIキーの形式を確認できません。OpenAIまたはGeminiのキーを1つ入力してください。';
    render();
    return;
  }
  state.apiSaving = true;
  clearActionMessage();
  render();

  try {
    await wait(API_SAVE_BUSY_MS);
    state.settings.apiKey = cleanKey;
    state.providerAuthenticated = false;
    state.openAiModelConfirmed = true;
    state.analysisStartConfirmed = false;
    forgetPersistedSettings();
    state.apiKeyDraft = '';
    apiInputUserTouched = false;
    state.apiPanelOpen = false;
    state.apiGateMessage =
      providerStatus.mode === 'openai'
        ? `${getOpenAIModelOption(state.openAiModelId).label}を選択済み。開始ボタンを押すまで実行しません。`
        : '開始ボタンを押すまで実行しません。';
    resetAnalysisSessionForApiChange();
  } finally {
    state.apiSaving = false;
    showActionMessage({
      summary: `${providerStatus.mode === 'openai' ? 'OpenAI' : 'Gemini'}キーを設定しました。認証は「情報収集・分析・企画作成を開始」の実行時に確認します。`,
    });
    render();
  }
}

function normalizeEnteredApiKey(value) {
  return String(value || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\s+/g, '');
}

function rebuildReport({ advanceSearch = false } = {}) {
  state.providerSummary = null;
  clearActionMessage();
  state.planSamples = {};
  if (advanceSearch) {
    state.searchSeed += 1;
    state.variantSeed = state.searchSeed;
  }
  state.report = createReport();
  render();
}

async function fetchRssObservations(signal) {
  const searchParams = {
    categoryId: state.selectedCategoryId,
    timeWindow: state.timeWindow,
    audience: state.audience,
    searchSeed: state.searchSeed,
  };
  if (!shouldUseLocalTrendApi()) {
    const payload = await searchTrendObservations(searchParams);
    return payload.observations;
  }
  const response = await fetch(buildTrendSearchUrl(searchParams), { signal });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.ok) {
    throw new Error(payload.error || '公開Web/RSS取得に失敗しました。');
  }
  if (!Array.isArray(payload.observations) || payload.observations.length === 0) {
    throw new Error('公開Web/RSSの取得結果がありません。再検索してください。');
  }
  return payload.observations;
}

function currentXOptions() {
  return xSearchOptions({ ...state.x, categoryId: state.selectedCategoryId, searchSeed:state.searchSeed });
}

async function fetchXObservations({ force = false, signal } = {}) {
  if (state.x.mode === 'rss') throw new Error('Xを使わない設定です。利用する場合は取得元を切り替えてください。');
  if (!shouldUseLocalTrendApi()) throw new Error('X検索はローカル版で利用できます。');
  if (!state.x.token) throw new Error('XのBearer Tokenを専用欄で設定してください。');
  const options = currentXOptions();
  const signature = JSON.stringify(options);
  if (!force && state.x.signature === signature && state.x.result && Date.now() - Date.parse(state.x.result.observedAt) < 300_000) return state.x.result.observations;
  state.x.error = ''; state.x.result = null;
  let response;
  try {
    response = await fetch('/api/x-search', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.x.token}` },
      body: JSON.stringify(options), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
    });
  } catch { throw new Error('ローカルのX検索に接続できないか、タイムアウトしました。'); }
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) {
    if (response.status === 401 || response.status === 403) state.x.verified = false;
    throw new Error(result.error || `X検索エラー（HTTP ${response.status}）`);
  }
  if (!Array.isArray(result.observations)) throw new Error('X検索の応答を読み取れませんでした。');
  result.observations = applyXHistory(result.observations, state.x.history);
  state.x.result = result; state.x.signature = signature; state.x.verified = true;
  return result.observations;
}

async function fetchTrendObservations(signal) {
  if (state.x.mode === 'rss') {
    const fresh = newEvidenceOnly(await fetchRssObservations(signal), state.historyByCategory[state.selectedCategoryId]?.evidenceKeys);
    if (!fresh.length) throw new Error('指定期間内に未使用の公開Web根拠がありません。以前の題材を新しい結果として再利用しません。');
    return fresh;
  }
  if (state.x.mode !== 'both') throw new Error('X単独の分析は利用できません。公開Webと合わせて分析してください。');
  let xPosts;
  try { xPosts = newEvidenceOnly(await fetchXObservations({ signal }), state.historyByCategory[state.selectedCategoryId]?.evidenceKeys); }
  catch (error) { state.x.error = error.message; throw error; }
  if (!xPosts.length) throw new Error('Xの補助情報が0件のため複合分析を開始できません。検索条件を変更するか、Xを使わない設定を選んでください。');
  const rss = newEvidenceOnly(await fetchRssObservations(signal), state.historyByCategory[state.selectedCategoryId]?.evidenceKeys);
  if (!rss.length) throw new Error('指定期間内に未使用の公開Web根拠がありません。X単独の企画には切り替えません。');
  return [...rss, ...xPosts];
}

function bindXControls() {
  const x = state.x;
  const bind = (selector, event, action) => document.querySelector(selector)?.addEventListener(event, action);
  bind('#x-token-form', 'submit', event => {
    event.preventDefault();
    if (isUiWorking()) return;
    const input = document.querySelector('#x-token');
    const token = input?.value.trim().replace(/^Bearer\s+/i, '') || '';
    if (!token || /\s/.test(token) || token.length > 4096) { x.error = 'Bearer Tokenを空白なしで入力してください。'; render(); return; }
    input.value = '';
    x.token = token; x.editing = false; x.verified = false; x.error = ''; x.result = null; x.signature = ''; x.history.clear();
    render();
  });
  bind('#x-token-edit', 'click', () => { x.editing = true; render(); document.querySelector('#x-token')?.focus(); });
  bind('#x-token-cancel', 'click', () => { x.editing = false; render(); });
  bind('#x-token-clear', 'click', () => { state.x = createXState(); render(); });
  document.querySelectorAll('[name="x-source-mode"]').forEach(input => input.addEventListener('change', event => {
    if (isUiWorking()) return;
    if (event.target.value !== 'rss' && !shouldUseLocalTrendApi()) return;
    x.mode = event.target.value; x.error = ''; render();
  }));
  for (const [selector, key, type] of [['#x-query','query'],['#x-period','period'],['#x-sort','sortOrder'],['#x-limit','maxResults','number'],['#x-exclude-replies','excludeReplies','boolean'],['#x-authors','includeAuthors','boolean']]) {
    bind(selector, 'change', event => {
      x[key] = type === 'boolean' ? event.target.checked : type === 'number' ? Number(event.target.value) : event.target.value;
      x.result = null; x.signature = ''; x.error = ''; render();
    });
  }
}

function isStaticPagesRuntime() {
  return globalThis.location?.hostname?.endsWith('github.io') ?? false;
}

function shouldUseLocalTrendApi() {
  return canUseLocalApi(globalThis.location);
}

async function refreshTrendObservations({ runProvider = false, announce = false, signal } = {}) {
  rememberCreativeReport(state.historyByCategory, state.report);
  if (isUiWorking()) return;
  const previous = signal && {
    observations: state.observations, providerSummary: state.providerSummary, planSamples: state.planSamples,
    report: state.report, reportFromFile: state.reportFromFile,
  };
  reportImportVersion += 1;
  state.reportFromFile = false;
  state.searchBusy = true;
  state.providerSummary = null;
  state.planSamples = {};
  state.observations = [];
  state.report = createReport();
  clearActionMessage();
  render();

  let didLoad = false;
  try {
    const observations = await fetchTrendObservations(signal);
    signal?.throwIfAborted();
    state.observations = observations;
    state.report = createReport();
    didLoad = true;
    if (announce) {
      showActionMessage({
        summary: `公開Web検索${state.searchSeed + 1}回目から別案を作りました。`,
      });
    }
  } catch (error) {
    if (signal?.aborted) {
      Object.assign(state, previous);
      return;
    }
    state.observations = [];
    state.report = createReport();
    showActionMessage({
      summary: '取得に失敗しました。',
      risk_note: error instanceof Error ? error.message : '取得できませんでした。',
    });
  } finally {
    state.searchBusy = false;
    render();
  }

  if (didLoad && runProvider) {
    runProviderDeepening();
  }
}

function suggestMore() {
  if (isUiWorking()) return;
  state.x.signature = '';
  state.searchSeed += 1;
  state.variantSeed = state.searchSeed;
  refreshTrendObservations({ runProvider: true, announce: true });
}

async function copyMarkdown() {
  if (!hasReadableReport() || isUiWorking()) return;
  const result = await copyTextToClipboard(toMarkdown(state.report));
  showActionMessage(copyMessage(result, 'レポートをコピーしました。'));
  render();
}

async function copyPlanPrompt(planId) {
  const plan = state.report.creativePlans.find((item) => item.id === planId);
  if (!plan) return;

  const result = await copyTextToClipboard(plan.aiDraftPrompt);
  showActionMessage(copyMessage(result, `「${plan.titleCandidates[0]}」のAI貼り付け用プロンプトをコピーしました。`));
  render();
}

async function generatePlanSample(planId) {
  if (isUiWorking()) return;
  const plan = state.report.creativePlans.find((item) => item.id === planId);
  if (!plan) return;

  const providerStatus = currentProviderStatus();
  if (!providerStatus.provider.connected) {
    state.planSamples = {
      ...state.planSamples,
      [planId]: {
        status: 'error',
        text: '参考文章を生成するには、最初にOpenAIまたはGeminiのAPIキーを入力してください。',
      },
    };
    render();
    return;
  }

  const previousSamples = state.planSamples;
  const operation = aiOperations.begin();
  state.planSamples = {
    ...state.planSamples,
    [planId]: {
      status: 'loading',
      text: '参考文章を生成中です。',
    },
  };
  if (providerStatus.mode === 'openai') resetOpenAiModelRoute();
  state.draftBusy = true;
  render();

  try {
    const result = await runDraftSample({
      provider: providerStatus.mode,
      apiKey: providerStatus.apiKey,
      draftPrompt: plan.aiDraftPrompt,
      signal: operation.signal,
      proxyBase: PROVIDER_PROXY,
      selectedModelId: state.openAiModelId,
      onAuthenticated: () => confirmProviderAuthentication(operation),
      onModelRoute:
        providerStatus.mode === 'openai' ? (event) => { operation.check(); handleOpenAiModelRoute('draft', event); } : undefined,
    });
    operation.check();
    const sampleText = result.text?.trim();
    if (!sampleText) {
      throw new Error('参考文章として表示できる本文が返りませんでした。もう一度生成してください。');
    }
    plan.sampleText = sampleText;
    state.planSamples = {
      ...state.planSamples,
      [planId]: {
        status: 'done',
        text: sampleText,
      },
    };
  } catch (error) {
    if (operation.signal.aborted) {
      if (operation.isCurrent()) state.planSamples = previousSamples;
      return;
    }
    if (isProviderAuthError(error)) {
      state.draftBusy = false;
      handleProviderAuthFailure(providerStatus);
      return;
    }
    state.planSamples = {
      ...state.planSamples,
      [planId]: {
        status: 'error',
        text: error?.message ?? '参考文章生成に失敗しました。',
        rejectedText: error?.rejectedText ?? '',
      },
    };
  } finally {
    if (operation.isCurrent()) { state.draftBusy = false; operation.finish(); render(); }
  }
}

function recheckPlanSample(planId) {
  if (isUiWorking()) return;
  const plan = state.report.creativePlans.find(item => item.id === planId);
  const rejectedText = state.planSamples[planId]?.rejectedText;
  if (!plan || !rejectedText) return;
  try {
    const result = validateDraftSampleText(rejectedText, plan.aiDraftPrompt);
    plan.sampleText = result.text;
    state.planSamples[planId] = { status: 'done', text: result.text };
  } catch (error) {
    state.planSamples[planId] = { status: 'error', text: error.message, rejectedText };
  }
  render();
}

async function copyPlanSample(planId) {
  const sample = state.planSamples[planId];
  if (!sample?.text || sample.status !== 'done') return;

  const result = await copyTextToClipboard(sample.text);
  showActionMessage(copyMessage(result, '参考文章をコピーしました。'));
  render();
}

function copyMessage(result, successSummary) {
  if (result.ok) {
    return {
      summary: successSummary,
      risk_note: 'APIキーはコピー内容に含めていません。',
      next_actions: ['他AIに貼り付けて本文生成に使えます。'],
    };
  }

  return {
    summary: 'ブラウザの権限でコピーできませんでした。',
    risk_note:
      result.reason === 'clipboard-denied'
        ? 'この内蔵ブラウザではクリップボード書き込みが拒否されています。'
        : 'クリップボード機能が利用できません。',
    next_actions: ['プロンプト欄の文章を選択してコピーしてください。'],
  };
}

function jsonFileName(report) {
  const category = report?.category?.id ?? 'report';
  return `monogatari-buzz-maker-${category}-${exportTimestamp()}.json`;
}

function disabledAttr(isDisabled) {
  return isDisabled ? 'disabled aria-disabled="true"' : '';
}

async function importJson(event) {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (!file || isUiWorking() || state.fileDialogBusy) return;
  const version = ++reportImportVersion;
  const canApply = () => version === reportImportVersion && !isUiWorking();

  try {
    const report = fromJson(await file.text());
    if (!canApply()) return;
    applyLoadedReport(report);
    state.providerSummary = null;
    showActionMessage({ summary: '根拠JSONを読み込みました。' });
  } catch (error) {
    if (!canApply()) return;
    showActionMessage({
      summary: 'JSONを読み込めませんでした。',
      risk_note: error instanceof Error ? error.message : 'ファイル形式を確認してください。',
      next_actions: ['物語バズメーカーで保存したJSONを選んでください。'],
    });
  }

  render();
}

function applyLoadedReport(loadedReport) {
  state.selectedCategoryId = loadedReport.category.id;
  state.timeWindow = loadedReport.timeWindow ?? state.timeWindow;
  state.audience = loadedReport.audience ?? state.audience;
  state.observations = loadedReport.trendClusters?.[0]?.observations ?? [];
  state.searchSeed = Math.max(0, ...state.observations.map(item => Number(item.searchRound) || 0));
  state.variantSeed = state.searchSeed;
  state.providerRunSignature = null;
  state.planSamples = Object.fromEntries(loadedReport.creativePlans.filter(plan=>plan.sampleText).map(plan=>[plan.id,{status:'done',text:plan.sampleText}]));
  state.report = loadedReport;
  state.reportFromFile = true;
}

async function saveExportFile(kind, { chooseDestination = false } = {}) {
  if (!hasReadableReport() || isUiWorking() || state.fileDialogBusy) return;
  const isDocx = kind === 'docx';
  const label = isDocx ? '資料DOCX' : '根拠JSON';
  try {
    const fileName = isDocx ? docxFileName(state.report) : jsonFileName(state.report);
    const mimeType = isDocx ? DOCX_MIME : 'application/json;charset=utf-8';
    const bytes = isDocx ? new Uint8Array(toDocxArrayBuffer(state.report)) : new TextEncoder().encode(toJson(state.report));
    const file = { fileName, mimeType, bytes };
    if (chooseDestination) {
      state.fileDialogBusy = true;
      showActionMessage({ summary: `${label}の保存先を選んでください。` });
      render();
    }
    const result = chooseDestination
      ? await saveBytesWithDialog({ ...file, nativeDialog: shouldUseLocalTrendApi() })
      : downloadReportFile(file);
    showActionMessage({
      summary: result.mode === 'download'
        ? `${label}のダウンロードを開始しました。`
        : `${label}を指定先に保存しました。`,
    });
  } catch (error) {
    const cancelled = error?.name === 'AbortError';
    showActionMessage({
      summary: cancelled ? '保存をキャンセルしました。' : `${label}を保存できませんでした。`,
      risk_note: cancelled ? undefined : (error instanceof Error ? error.message : 'ブラウザーの保存処理に失敗しました。'),
    });
  } finally {
    state.fileDialogBusy = false;
    render();
  }
}

async function runProviderDeepening() {
  if (isUiWorking()) return;
  const providerStatus = currentProviderStatus();
  if (providerStatus.mode === 'fixture' || providerStatus.mode === 'unknown') {
    state.providerSummary = {
      summary:
        providerStatus.mode === 'unknown'
          ? 'APIキー形式を判定できませんでした。'
          : 'APIキーを入力して開始してください。',
      risk_note: 'キーは入力欄とAPI送信以外には使いません。',
      next_actions: ['OpenAIまたはGeminiのキーを画面上で入力してください。'],
    };
    render();
    return;
  }
  if (!hasLiveObservations()) {
    refreshTrendObservations({ runProvider: true });
    return;
  }

  const operation = aiOperations.begin();
  const previousSummary = state.providerSummary;
  const runSignature = currentProviderRunSignature(providerStatus);
  state.providerRunSignature = runSignature;
  state.providerSummary = {
    summary: 'API稼働中',
    risk_note: `${providerStatus.provider.name}で分析を生成しています。`,
    next_actions: [],
  };
  resetOpenAiModelRoute();
  state.providerBusy = true;
  render();

  try {
    // Keep both original requests and their successful results. A denial or
    // unknown outcome also blocks later retries by the other request.
    const retryState = { blocked: false };
    const [summaryResult, designResult] = await Promise.allSettled([
      runOneProvider(providerStatus.mode, providerStatus.apiKey, operation, retryState),
      runOnePlanDesign(providerStatus.mode, providerStatus.apiKey, operation, retryState),
    ]);
    if (operation.signal.aborted) { if (operation.isCurrent()) state.providerSummary = previousSummary; return; }
    operation.check();
    if (state.providerRunSignature !== runSignature) return;
    if ([summaryResult, designResult].some(resultHasProviderAuthError)) {
      state.providerBusy = false;
      handleProviderAuthFailure(providerStatus);
      return;
    }
    const reportAnalysisStatus = summaryResult.status === 'fulfilled'
      ? applyProviderReportAnalysis(summaryResult.value.summary)
      : null; // mergeProviderResults already includes the analysis error.
    const designStatus =
      designResult.status === 'fulfilled'
        ? applyProviderPlanDesigns(designResult.value.design, providerStatus)
        : {
            applied: 0,
            risk_note: designResult.reason?.message ?? '設計メモ生成に失敗しました。',
          };
    state.providerSummary = ensureReadableProviderSummary(
      mergeProviderResults([summaryResult]),
      state.report,
      providerStatus,
      combineProviderStatuses(reportAnalysisStatus, designStatus),
    );
    if (retryState.blocked) {
      // Preserve creative suggestions, but never add generic retry advice.
      state.providerSummary.next_actions = summaryResult.status === 'fulfilled'
        ? summaryResult.value.summary.next_actions ?? []
        : [];
    }
    return { complete: summaryResult.status === 'fulfilled' && designStatus.applied > 0 };
  } finally {
    if (!operation.isCurrent()) return;
    operation.finish();
    if (state.providerRunSignature !== runSignature) return;
    state.providerBusy = false;
    render();
  }
}

function resultHasProviderAuthError(result) {
  return result.status === 'rejected' && isProviderAuthError(result.reason);
}

function isProviderAuthError(error) {
  return error?.category === 'authentication';
}

function confirmProviderAuthentication(operation) {
  operation.check();
  state.providerAuthenticated = true;
}

function handleProviderAuthFailure(providerStatus) {
  state.settings.apiKey = '';
  state.providerAuthenticated = false;
  state.openAiModelConfirmed = true;
  state.analysisStartConfirmed = false;
  state.apiKeyDraft = '';
  apiInputUserTouched = false;
  state.apiPanelOpen = true;
  state.apiGateMessage = `${providerStatus.provider.name}がAPIキーを認証できませんでした。API設定欄で有効なキーを入力し直してください。`;
  resetAnalysisSessionForApiChange();
  clearActionMessage();
  showActionMessage({
    summary: 'APIキーが認証されませんでした。',
    risk_note: `${providerStatus.provider.name}が認証情報を受理しませんでした。`,
    next_actions: ['API設定欄に有効なキーを設定し直してください。'],
  });
  render();
}

async function runOneProvider(provider, apiKey, operation, retryState) {
  const summary = await runProviderAnalysis({
    provider,
    retryState,
    signal: operation.signal,
    apiKey,
    report: state.report,
    proxyBase: PROVIDER_PROXY,
    selectedModelId: state.openAiModelId,
    onAuthenticated: () => confirmProviderAuthentication(operation),
    onModelRoute:
      provider === 'openai' ? (event) => { operation.check(); handleOpenAiModelRoute('analysis', event); } : undefined,
  });
  return { provider, summary };
}

async function runOnePlanDesign(provider, apiKey, operation, retryState) {
  const design = await runPlanDesignGeneration({
    provider,
    retryState,
    signal: operation.signal,
    apiKey,
    report: state.report,
    proxyBase: PROVIDER_PROXY,
    selectedModelId: state.openAiModelId,
    onAuthenticated: () => confirmProviderAuthentication(operation),
    onModelRoute:
      provider === 'openai' ? (event) => { operation.check(); handleOpenAiModelRoute('planDesign', event); } : undefined,
  });
  return { provider, design };
}

function handleOpenAiModelRoute(path, event) {
  if (!event?.modelId) return;
  if (event.phase === 'trying') {
    state.openAiModelRoute = {
      ...state.openAiModelRoute,
      attemptedByPath: {
        ...state.openAiModelRoute.attemptedByPath,
        [path]: event.modelId,
      },
    };
  } else if (event.phase === 'adopted') {
    state.openAiModelRoute = {
      ...state.openAiModelRoute,
      attemptedByPath: {
        ...state.openAiModelRoute.attemptedByPath,
        [path]: event.modelId,
      },
      adoptedByPath: {
        ...state.openAiModelRoute.adoptedByPath,
        [path]: event.modelId,
      },
    };
  }
  render();
}

function applyProviderReportAnalysis(summary) {
  let applied = 0;
  const nextReport = { ...state.report };

  if (summary.deepAnalysis) {
    nextReport.deepAnalysis = {
      ...(state.report.deepAnalysis ?? {}),
      ...summary.deepAnalysis,
      status: 'done',
      source: 'provider',
    };
    applied += 1;
  }

  if (Array.isArray(summary.categoryFitCards) && summary.categoryFitCards.length > 0) {
    nextReport.categoryFitCards = summary.categoryFitCards;
    applied += summary.categoryFitCards.length;
  }

  if (summary.beginnerGuide) {
    nextReport.beginnerGuide = summary.beginnerGuide;
    applied += 1;
  }

  if (Array.isArray(summary.evidenceCards) && summary.evidenceCards.length > 0) {
    const merged = mergeProviderEvidenceCards(state.report.evidenceCards, summary.evidenceCards);
    nextReport.evidenceCards = merged.cards;
    applied += merged.applied;
  }

  if (applied > 0) {
    state.report = refreshPlanDraftPrompts(nextReport);
  }

  return {
    applied,
    risk_note:
      applied > 0
        ? ''
        : '表示できる読み取り、判断、手順がありませんでした。',
  };
}

function mergeProviderEvidenceCards(currentCards = [], generatedCards = []) {
  let applied = 0;
  const byClaim = new Map(
    generatedCards
      .filter((card) => card.claim)
      .map((card) => [normalizeMatchKey(card.claim), card]),
  );
  const cards = currentCards.map((card, index) => {
    const generated = generatedCards.find((item) => item.index === index) ?? byClaim.get(normalizeMatchKey(card.claim));
    if (!generated) return card;
    const nextCard = {
      ...card,
      whyItMatters: generated.whyItMatters || card.whyItMatters,
      meaningForCreator: generated.meaningForCreator || card.meaningForCreator,
      creativeUse: generated.creativeUse || card.creativeUse,
    };
    if (
      nextCard.whyItMatters !== card.whyItMatters ||
      nextCard.meaningForCreator !== card.meaningForCreator ||
      nextCard.creativeUse !== card.creativeUse
    ) {
      applied += 1;
    }
    return nextCard;
  });
  return { cards, applied };
}

function applyProviderPlanDesigns(design, providerStatus) {
  const designById = new Map((design?.plans ?? []).map((plan) => [plan.id, plan]));
  let applied = 0;
  const nextReport = {
    ...state.report,
    creativePlans: state.report.creativePlans.map((plan) => {
      const generated = designById.get(plan.id);
      if (!generated) return plan;
      applied += 1;
      return {
        ...plan,
        ...providerPlanVisibleFields(plan, generated),
        sourceSynthesis: generated.sourceSynthesis,
        craftNotes: generated.craftNotes,
        storyArchitecture: generated.storyArchitecture,
        aiDesign: {
          status: 'done',
          provider: providerStatus.provider.name,
          model: design.used_model,
        },
      };
    }),
  };
  state.report = refreshPlanDraftPrompts(nextReport);
  return {
    applied,
    used_model: design.used_model,
    risk_note:
      applied > 0
        ? ''
        : '表示できる設計メモがありませんでした。',
  };
}

function combineProviderStatuses(...statuses) {
  return {
    risk_note: statuses
      .map((status) => status?.risk_note)
      .filter(Boolean)
      .join(' / '),
  };
}

function refreshPlanDraftPrompts(report) {
  return {
    ...report,
    creativePlans: (report.creativePlans ?? []).map((plan) => ({
      ...plan,
      aiDraftPrompt: buildPlanDraftPrompt(plan, report.category.id, report.trendClusters?.[0]),
    })),
  };
}

function normalizeMatchKey(value) {
  return String(value ?? '').replace(/\s+/g, '').slice(0, 80);
}

function providerPlanVisibleFields(plan, generated) {
  const fields = {};
  if (Array.isArray(generated.titleCandidates) && generated.titleCandidates.length > 0) {
    fields.titleCandidates = generated.titleCandidates;
  }
  for (const field of ['audiencePromise', 'emotionalHook', 'premise', 'exampleDetail', 'opening', 'differentiation']) {
    if (generated[field]) fields[field] = generated[field];
  }
  if (Array.isArray(generated.outline) && generated.outline.length > 0) {
    fields.outline = generated.outline;
  }
  if (generated.creatorBrief) {
    fields.creatorBrief = {
      ...(plan.creatorBrief ?? {}),
      ...generated.creatorBrief,
    };
  }
  return fields;
}

function mergeProviderResults(results) {
  const successes = results.filter((result) => result.status === 'fulfilled').map((result) => result.value);
  const failures = results.filter((result) => result.status === 'rejected');
  const riskNotes = successes.map((item) => item.summary.risk_note).filter(Boolean);

  if (successes.length === 0) {
    return {
      summary: 'AI分析サマリーに失敗しました。',
      risk_note: failures.map((result) => result.reason?.message ?? 'APIエラー').join(' / '),
      next_actions: ['キー、クォータ、ブラウザからのAPI到達性を確認してください。'],
    };
  }

  return {
    summary: successes.map((item) => stripProviderPrefix(item.summary.summary || 'レビュー完了')).join(' / '),
    used_model: successes
      .map((item) => `${providerName(item.provider)} ${item.summary.used_model ?? ''}`.trim())
      .filter(Boolean)
      .join(' / '),
    fallback_chain: successes.flatMap((item) =>
      (item.summary.fallback_chain ?? []).map((attempt) => ({
        ...attempt,
        provider: providerName(item.provider),
      })),
    ),
    strongest_signal: successes.map((item) => item.summary.strongest_signal).filter(Boolean).join(' / '),
    practical_revision: successes.map((item) => item.summary.practical_revision).filter(Boolean).join(' / '),
    risk_note: riskNotes.join(' / '),
    next_actions: successes.flatMap((item) => item.summary.next_actions ?? []),
  };
}

function ensureReadableProviderSummary(summary, report, providerStatus, designStatus = null) {
  const visibleText = [
    summary.summary,
    summary.strongest_signal,
    summary.practical_revision,
    summary.risk_note,
    ...(summary.next_actions ?? []),
  ].join(' ');
  const normalizedSummary = stripProviderPrefix(summary.summary ?? '').replace('レビュー完了', '').trim();
  const hasSubstantiveReview =
    normalizedSummary.length >= 80 ||
    [summary.strongest_signal, summary.practical_revision, ...(summary.next_actions ?? [])].some(
      (value) => String(value ?? '').trim().length >= 12,
    );
  if (visibleText.replace(`${providerName(providerStatus.mode)}: レビュー完了`, '').trim().length >= 20 && hasSubstantiveReview) {
    return {
      ...summary,
      summary: stripProviderPrefix(summary.summary ?? '追加分析'),
      risk_note: [summary.risk_note, designStatus?.risk_note].filter(Boolean).join(' / '),
    };
  }

  return {
    summary: 'AI分析サマリーは具体性不足のため表示しません。',
    strongest_signal: '',
    practical_revision: '',
    risk_note: [summary.risk_note, designStatus?.risk_note].filter(Boolean).join(' / '),
    next_actions: [
      'APIキー、クォータ、またはモデル応答を確認して、もう一度AI分析サマリーを更新してください。',
    ],
  };
}

function stripProviderPrefix(value) {
  return String(value ?? '')
    .replace(/^\s*(Gemini|OpenAI)\s*[:：]\s*/i, '')
    .trim();
}

function renderAnalysisBusyBanner(report, providerStatus) {
  const label = state.x.busy ? 'X検索中' : state.searchBusy ? '公開データ取得中' : state.apiSaving ? 'API接続中' : state.draftBusy ? 'API稼働中' : 'API分析中';
  const detail = state.apiSaving
    ? 'APIキーを確認しています'
    : state.x.busy ? 'Xの公開投稿を取得しています'
    : state.searchBusy
      ? `${report.category.label}の${state.x.mode === 'rss' ? '公開RSS' : '公開RSSとX投稿'}を取得しています`
      : state.draftBusy
        ? 'AIで参考文章を生成しています'
        : `AIで${report.category.label}を分析しています`;

  return `
    <div class="analysis-busy-banner" role="status" aria-live="assertive">
      <span class="api-running-dot" aria-hidden="true"></span>
      <strong>${escapeHtml(label)}</strong>
      <span>${escapeHtml(detail)}</span>
    </div>
  `;
}

function renderResearchReceipt(report) {
  const observations = report.trendClusters?.[0]?.observations ?? [];
  if (!observations.length) return '';
  const published = observations.map(item => Date.parse(item.publishedAt)).filter(Number.isFinite);
  const range = published.length ? `${formatDataTimestamp(new Date(Math.min(...published)))} 〜 ${formatDataTimestamp(new Date(Math.max(...published)))}` : '日時不明';
  const web = observations.filter(item => item.sourceType === 'public-web-rss').length;
  const x = observations.filter(item => item.sourceType === 'x-api').length;
  const round = Math.max(0, ...observations.map(item => Number(item.searchRound) || 0)) + 1;
  return `<p class="research-receipt">今回の根拠：公開Web ${web}件${x ? ` ＋ X ${x}件` : ''} ／ 出典日時（RSS配信／X投稿） ${escapeHtml(range)} ／ 取得 ${escapeHtml(latestObservationTimestamp(report))} ／ 検索${round}回目</p>`;
}

function renderInsightDashboard(report) {
  const cluster = report.trendClusters[0];
  const dataTimestamp = latestObservationTimestamp(report);
  if (!cluster.evidenceCount) {
    return `
      <section class="insight-dashboard empty-dashboard" aria-label="分析チャート">
        <div class="dashboard-lead">
          <p class="panel-label">分析チャート</p>
          <h2>${state.searchBusy ? '公開Web検索中です。' : '公開Web検索の結果がありません。'}</h2>
          <p>${state.searchBusy ? '検索結果を取得してから、根拠量と狙い目を表示します。' : '取得できていない根拠を数値化しません。再検索してください。'}</p>
        </div>
      </section>
    `;
  }
  const decisionScores = buildDecisionScores(report);
  const opportunityScore = calculateOpportunityScore(cluster);

  return `
    <section class="insight-dashboard" aria-label="取得状況">
      <div class="dashboard-lead">
        ${renderDataLabel('取得状況', dataTimestamp)}
        <h2>企画に使った情報の内訳</h2>
        <p>${escapeHtml(decisionNarrative(report, decisionScores))}</p>
      </div>
      <div class="opportunity-meter" role="img" aria-label="総合狙い目 ${opportunityScore}点">
        <div class="meter-ring" style="--meter: ${opportunityScore * 3.6}deg">
          <span>${opportunityScore}</span>
          <small>狙い目</small>
        </div>
      </div>
      <div class="decision-chart-grid">
        ${renderRadarChart(decisionScores)}
        ${renderDecisionTable(report, decisionScores)}
      </div>
      <div class="chart-notes">
        <span>確認項目: 取得量、鮮度、重なり、飽和</span>
        <span>取得元: ${cluster.sourceSignals.map((signal) => signal.label).slice(0, 4).map(escapeHtml).join(' / ')}</span>
      </div>
    </section>
  `;
}

function buildDecisionScores(report) {
  const cluster = report.trendClusters[0];
  const text = JSON.stringify(cluster.observations);
  const metrics = cluster.observations.map((observation) => observation.metrics ?? {});
  const averageMetric = (key) =>
    metrics.reduce((sum, item) => sum + Number(item[key] || 0), 0) / Math.max(1, metrics.length);
  const painWords = ['不安', '悩み', '失敗', '評価', '生活', '仕事', 'お金', '家族', '読者', '保存', 'コメント'];
  const storyWords = ['漫画', '小説', '物語', 'ドラマ', '主人公', '章', '連載', '第1話', '読み切り', '動画'];
  const coOccurrence = averageMetric('coOccurrenceScore');
  const categoryMatch = averageMetric('categoryMatchScore');
  const hatenaSignal = averageMetric('hatenaHotEntryScore');
  const sourceDiversity = averageMetric('sourceDiversity');
  const painClarity = clampScore(38 + painWords.filter((word) => text.includes(word)).length * 6 + coOccurrence * 0.22 + cluster.evidenceCount * 2);
  const storyFit = clampScore(42 + storyWords.filter((word) => text.includes(word)).length * 5 + categoryMatch * 0.25 + cluster.confidenceScore * 0.18);
  const freshness = clampScore(cluster.noveltyScore * 0.44 + cluster.momentumScore * 0.36 + averageMetric('recencyScore') * 0.2);
  const competition = clampScore(30 + cluster.sourceCount * 7 + sourceDiversity * 4 + hatenaSignal * 0.1 + Math.max(0, 4 - cluster.evidenceCount) * 5);
  const mediumBonus = {
    'story-manga': text.includes('漫画') || text.includes('第1話') ? 16 : 8,
    'short-video': text.includes('動画') || text.includes('保存') ? 16 : 8,
    'trend-explainer': text.includes('解説') || text.includes('仕組み') ? 16 : 10,
    'long-novel': text.includes('小説') || text.includes('長編') || text.includes('章') ? 16 : 8,
  };
  const mediumFit = clampScore(storyFit * 0.55 + painClarity * 0.2 + categoryMatch * 0.12 + coOccurrence * 0.08 + (mediumBonus[report.category.id] ?? 8));
  return { freshness, storyFit, painClarity, competition, mediumFit };
}

function decisionNarrative(report, scores) {
  const categoryMoves = {
    'story-manga': '数値は漫画向け取得根拠の量、鮮度、重なりを確認するためのものです。',
    'short-video': '数値は短尺動画向け取得根拠の量、鮮度、重なりを確認するためのものです。',
    'trend-explainer': '数値は解説動画向け取得根拠の量、鮮度、重なりを確認するためのものです。',
    'long-novel': '数値は小説向け取得根拠の量、鮮度、重なりを確認するためのものです。',
  };
  if (scores.competition >= 70) {
    return `${categoryMoves[report.category.id]} 類似話題が多いので、AI生成時に出典と固有名詞の扱いを確認してください。`;
  }
  return categoryMoves[report.category.id];
}

function mediumFitNote(categoryId) {
  const notes = {
    'story-manga': '漫画カテゴリの取得語と公開根拠の一致度',
    'short-video': '短尺動画カテゴリの取得語と公開根拠の一致度',
    'trend-explainer': '解説カテゴリの取得語と公開根拠の一致度',
    'long-novel': '小説カテゴリの取得語と公開根拠の一致度',
  };
  return notes[categoryId] ?? 'カテゴリと公開根拠の一致度';
}

function renderRadarChart(scores) {
  const axes = radarAxes(scores);
  const gridLevels = [20, 40, 60, 80, 100];
  const gridPolygons = gridLevels
    .map((level) => `<polygon class="radar-grid-line" points="${radarPoints(axes.map(() => level))}" />`)
    .join('');
  const axisLines = axes
    .map((_, index) => {
      const point = radarPoint(index, axes.length, 100);
      return `<line class="radar-axis" x1="110" y1="110" x2="${point.x}" y2="${point.y}" />`;
    })
    .join('');
  const axisLabels = axes
    .map((axis, index) => {
      const point = radarPoint(index, axes.length, 116);
      return `<text class="radar-label" x="${point.x}" y="${point.y}">${escapeHtml(axis.shortLabel)}</text>`;
    })
    .join('');
  const dataPoints = radarPoints(axes.map((axis) => axis.value));
  const markers = axes
    .map((axis, index) => {
      const point = radarPoint(index, axes.length, axis.value);
      return `<circle class="radar-marker" cx="${point.x}" cy="${point.y}" r="3"><title>${escapeHtml(axis.label)} ${axis.value}</title></circle>`;
    })
    .join('');

  return `
    <div class="radar-panel" role="img" aria-label="${axes.map((axis) => `${axis.label} ${axis.value}`).join('、')}">
      <svg class="radar-chart" viewBox="0 0 220 220" aria-hidden="true">
        ${gridPolygons}
        ${axisLines}
        <polygon class="radar-shape" points="${dataPoints}" />
        ${markers}
        ${axisLabels}
      </svg>
    </div>
  `;
}

function renderDecisionTable(report, scores) {
  const axes = radarAxes(scores);
  return `
    <table class="decision-table">
      <thead>
        <tr>
          <th>見る項目</th>
          <th>点</th>
          <th>確認すること</th>
        </tr>
      </thead>
      <tbody>
        ${axes
          .map(
            (axis) => `
              <tr>
                <th>${escapeHtml(axis.label)}</th>
                <td>${axis.value}</td>
                <td>${escapeHtml(axis.decision)}</td>
              </tr>
            `,
          )
          .join('')}
        <tr>
          <th>カテゴリ適性</th>
          <td>${clampScore(scores.mediumFit)}</td>
          <td>${escapeHtml(mediumFitNote(report.category.id))}</td>
        </tr>
      </tbody>
    </table>
  `;
}

function radarAxes(scores) {
  const competitionRoom = clampScore(100 - scores.competition);
  return [
    {
      label: '題材の鮮度',
      shortLabel: '鮮度',
      value: clampScore(scores.freshness),
      decision: '取得時刻と反応量を確認する。',
    },
    {
      label: 'カテゴリ一致',
      shortLabel: '一致',
      value: clampScore(scores.storyFit),
      decision: 'カテゴリ語と取得語の重なりを確認する。',
    },
    {
      label: '取得語の具体度',
      shortLabel: '具体度',
      value: clampScore(scores.painClarity),
      decision: '見出し、タグ、検索語の具体性を確認する。',
    },
    {
      label: '類似話題の少なさ',
      shortLabel: '余地',
      value: competitionRoom,
      decision: '同種ソースに偏っていないか確認する。',
    },
    {
      label: '媒体カテゴリ一致',
      shortLabel: '媒体',
      value: clampScore(scores.mediumFit),
      decision: '選択カテゴリと取得語の近さを確認する。',
    },
  ];
}

function radarPoints(values) {
  return values.map((value, index) => {
    const point = radarPoint(index, values.length, value);
    return `${point.x},${point.y}`;
  }).join(' ');
}

function radarPoint(index, total, value) {
  const radius = 82 * (clampScore(value) / 100);
  const angle = -Math.PI / 2 + (index * Math.PI * 2) / total;
  return {
    x: Number((110 + Math.cos(angle) * radius).toFixed(2)),
    y: Number((110 + Math.sin(angle) * radius).toFixed(2)),
  };
}

function latestObservationTimestamp(report) {
  const timestamps = report.trendClusters
    .flatMap((cluster) => cluster.observations)
    .map((observation) => Date.parse(observation.observedAt))
    .filter(Number.isFinite);
  if (timestamps.length === 0) return '';
  return formatDataTimestamp(new Date(Math.max(...timestamps)));
}

function formatDataTimestamp(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function renderDataLabel(label, timestamp = '') {
  return `
    <p class="panel-label data-label">
      <span>${escapeHtml(label)}</span>
      ${timestamp ? `<small class="data-time">取得 ${escapeHtml(timestamp)}</small>` : ''}
    </p>
  `;
}

function renderCreatorSignal(signal) {
  return `
    <div class="signal-item">
      <strong>${escapeHtml(signal.label)}</strong>
      <span>${escapeHtml(signal.detail)}</span>
    </div>
  `;
}

function renderEvidenceCard(card) {
  const sourceUrl = safeUrl(card.sourceUrls?.[0]);
  return `
    <article class="evidence-card">
      <h3>${escapeHtml(card.claim)}</h3>
      <dl class="evidence-breakdown">
        <div>
          <dt>観測</dt>
          <dd>${escapeHtml(card.observation)}</dd>
        </div>
        <div>
          <dt>AI読み取り</dt>
          <dd>${escapeHtml(card.meaningForCreator)}</dd>
        </div>
        <div>
          <dt>AI企画判断</dt>
          <dd>${escapeHtml(card.creativeUse)}</dd>
        </div>
      </dl>
      <small>
        ${escapeHtml(card.source)} / ${card.sourceType === 'x-api' ? '投稿日時' : 'RSS配信日時'} ${escapeHtml(card.publishedAt ? formatDataTimestamp(new Date(card.publishedAt)) : '日時不明')} / 取得 ${escapeHtml(card.timeWindow ? formatDataTimestamp(new Date(card.timeWindow)) : '日時不明')}<br/>${escapeHtml(card.metricsSummary)}
        ${sourceUrl ? `<a class="evidence-link" href="${escapeAttr(sourceUrl)}" target="_blank" rel="noreferrer">取得元の記事を開く</a>` : ''}
      </small>
    </article>
  `;
}

function safeUrl(value) {
  const url = String(value ?? '').trim();
  return /^https?:\/\//i.test(url) ? url : '';
}

function distinctSearchQueries(report) {
  const observations = report.trendClusters?.[0]?.observations ?? [];
  return [...new Set(observations.map((item) => String(item.query ?? '').trim()).filter(Boolean))].slice(0, 6);
}

function renderCategoryFitCard(card) {
  return `
    <article class="fit-card">
      <h3>${escapeHtml(card.title)}</h3>
      <p>${escapeHtml(card.whyThisMedium)}</p>
      <dl>
        <div>
          <dt>制作時に確認すること</dt>
          <dd>${escapeHtml(card.creatorMove)}</dd>
        </div>
        <div>
          <dt>例</dt>
          <dd>${escapeHtml(card.example)}</dd>
        </div>
      </dl>
      <small>${escapeHtml(card.evidenceAnchor)}</small>
    </article>
  `;
}

function planSectionState(report) {
  const hasGeneratedPlans = (report.creativePlans ?? []).some(isGeneratedPlan);
  return hasGeneratedPlans
    ? {
        label: '企画案',
        heading: '制作案',
        description: '',
      }
    : {
        label: '取得根拠',
        heading: '制作案の根拠',
        description: '',
      };
}

function renderCreativePlan(plan, index) {
  const brief = plan.creatorBrief;
  const disabled = disabledAttr(isUiWorking());
  return `
    <article class="plan-card">
      <div class="plan-card-head">
        <span class="plan-badge">案${index + 1} / ${escapeHtml(plan.formatLabel)}</span>
        <h3>${escapeHtml(plan.titleCandidates[0])}</h3>
      </div>
      <p class="promise">${escapeHtml(plan.audiencePromise)}</p>

      ${renderSourceSynthesis(plan.sourceSynthesis)}
      <div class="brief-panel">
        <h4>${escapeHtml(planBriefHeading(plan))}</h4>
        <dl>
          <div><dt>主人公</dt><dd>${escapeHtml(brief.protagonist)}</dd></div>
          <div><dt>舞台</dt><dd>${escapeHtml(brief.setting)}</dd></div>
          <div><dt>最初の事件</dt><dd>${escapeHtml(brief.incitingIncident)}</dd></div>
          <div><dt>対立</dt><dd>${escapeHtml(brief.conflict)}</dd></div>
          <div><dt>最後に選ばせること</dt><dd>${escapeHtml(brief.choice)}</dd></div>
          <div><dt>読後感</dt><dd>${escapeHtml(brief.payoff)}</dd></div>
        </dl>
      </div>

      ${renderCraftNotes(plan)}

      ${renderStoryArchitecture(plan.storyArchitecture)}

      ${renderRetentionDesign(plan.retentionDesign)}

      <h4>初回具体例</h4>
      <p>${escapeHtml(plan.exampleDetail)}</p>

      <h4>取得根拠</h4>
      <ul>${plan.reasonToWin.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>

      <h4>本文・台本の流れ</h4>
      <ol>${plan.outline.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ol>

      <h4>冒頭例</h4>
      <blockquote>${escapeHtml(plan.opening)}</blockquote>

      <div class="prompt-box">
        <div class="prompt-head">
          <h4>本文生成用プロンプト</h4>
          <button class="secondary-action compact" type="button" data-copy-plan-id="${escapeAttr(plan.id)}" ${disabled}>このプロンプトをコピー</button>
        </div>
        <textarea readonly>${escapeTextarea(plan.aiDraftPrompt)}</textarea>
      </div>

      ${renderPlanSample(plan)}
    </article>
  `;
}

function renderSourceSynthesis(synthesis) {
  if (!synthesis) return '';
  return `<div class="source-synthesis"><h4>複合分析 → 物語への反映</h4><p>${escapeHtml(synthesis.creativeTransfer)}</p><ul>${synthesis.evidence.map(item => `<li>${escapeHtml(item.source)}：${escapeHtml(item.title)}</li>`).join('')}</ul></div>`;
}

function planBriefHeading(plan) {
  return '案の要点';
}

function isGeneratedPlan(plan) {
  return plan?.aiDesign?.status === 'done';
}

function renderCraftNotes(plan) {
  const notes = plan.craftNotes ?? [];
  return `
    <div class="craft-panel">
      <h4>プロ向け設計メモ</h4>
      ${
        notes.length
          ? `<dl>${notes.map((note) => `<div><dt>${escapeHtml(note.label)}</dt><dd>${escapeHtml(note.detail)}</dd></div>`).join('')}</dl>`
          : renderAiDesignPlaceholder('未生成')
      }
    </div>
  `;
}

function renderStoryArchitecture(architecture) {
  if (!architecture?.notes?.length) {
    return `
      <div class="architecture-panel">
        <h4>物語・台本設計</h4>
        ${renderAiDesignPlaceholder('未生成')}
      </div>
    `;
  }

  return `
    <div class="architecture-panel">
      <h4>物語・台本設計</h4>
      <dl>
        ${architecture.notes
          .map((note) => `<div><dt>${escapeHtml(note.label)}</dt><dd>${escapeHtml(note.detail)}</dd></div>`)
          .join('')}
      </dl>
    </div>
  `;
}

function renderAiDesignPlaceholder(message) {
  const busyText = state.providerBusy ? '生成中' : message;
  return `<p class="ai-design-placeholder">${escapeHtml(busyText)}</p>`;
}

function renderBeginnerGuide(report, timestamp = '') {
  const guide = report.beginnerGuide;
  if (!guide) {
    return `
      <section class="beginner-guide panel">
        ${renderDataLabel('制作メモ', timestamp)}
        ${renderAiDesignPlaceholder('未生成')}
      </section>
    `;
  }

  return `
    <section class="beginner-guide panel">
      ${renderDataLabel('制作メモ', timestamp)}
      <div class="beginner-guide-head">
        <h2>制作メモ</h2>
        <p class="beginner-guide-title">${escapeHtml(guide.headline)}</p>
        <p>${escapeHtml(guide.promise)}</p>
      </div>
      <div class="beginner-output">
        <strong>初稿の出発点</strong>
        <span>${escapeHtml(guide.firstOutput)}</span>
      </div>
      <div class="beginner-step-grid">
        ${guide.steps
          .map(
            (step, index) => `
          <article class="beginner-step">
            <span>${index + 1}</span>
            <h3>${escapeHtml(step.label)}</h3>
            <p>${escapeHtml(step.action)}</p>
            <small>${escapeHtml(step.output)}</small>
          </article>
        `,
          )
          .join('')}
      </div>
      <div class="beginner-check-grid">
        <div>
          <h3>書く前の確認</h3>
          <ul>${guide.checklist.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>
        </div>
        <div>
          <h3>外すと弱くなる点</h3>
          <ul>${guide.avoid.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>
        </div>
      </div>
    </section>
  `;
}

function renderRetentionDesign(retentionDesign) {
  if (!retentionDesign) return '';

  return `
    <div class="retention-panel">
      <h4>長編維持項目（AI生成後）</h4>
      <dl>
        <div><dt>尺</dt><dd>${escapeHtml(retentionDesign.lengthGoal)}</dd></div>
        <div><dt>冒頭</dt><dd>${escapeHtml(retentionDesign.openingHook)}</dd></div>
        <div><dt>中盤</dt><dd>${escapeHtml(retentionDesign.middleKeep)}</dd></div>
        <div><dt>章末</dt><dd>${escapeHtml(retentionDesign.payoff)}</dd></div>
        <div><dt>次へ読ませる仕掛け</dt><dd>${escapeHtml(retentionDesign.continuationHook)}</dd></div>
      </dl>
    </div>
  `;
}

function renderPlanSample(plan) {
  const sample = state.planSamples[plan.id];
  const isLocked = !isApiReady() || isUiWorking();
  const text = sample?.text ?? '未生成';
  const className = sample ? `sample-output ${sample.status}` : 'sample-output empty';
  return `
    <div class="sample-box">
      <div class="prompt-head">
        <h4>自AIの参考文章</h4>
        <div class="sample-actions">
          <button class="primary-action compact" type="button" data-generate-plan-id="${escapeAttr(plan.id)}" ${sample?.status === 'loading' || isLocked ? 'disabled' : ''}>
            ${sample?.status === 'loading' ? '生成中' : '参考文章を生成'}
          </button>
          ${
            sample?.status === 'done'
              ? `<button class="secondary-action compact" type="button" data-copy-sample-id="${escapeAttr(plan.id)}">参考文章をコピー</button>`
              : ''
          }
        </div>
      </div>
      <div class="${className}">${formatMultilineText(text)}</div>
      ${sample?.status === 'error' && sample.rejectedText ? `<details class="rejected-sample"><summary>不採用の本文を確認</summary><div class="sample-output">${formatMultilineText(sample.rejectedText)}</div><button type="button" class="secondary-action compact" data-recheck-sample-id="${escapeAttr(plan.id)}">この本文を再検査（API使用なし）</button></details>` : ''}
    </div>
  `;
}

function renderActionMessage(message) {
  return `
    <div class="action-message" role="status" aria-live="polite">
      <strong>${escapeHtml(message.summary ?? '操作しました。')}</strong>
      ${message.risk_note ? `<span>${escapeHtml(message.risk_note)}</span>` : ''}
      ${Array.isArray(message.next_actions) ? message.next_actions.map((item) => `<span>${escapeHtml(item)}</span>`).join('') : ''}
    </div>
  `;
}

function renderProviderSummary(summary, timestamp = '') {
  return `
    <section class="provider-summary panel">
      ${renderDataLabel('AI分析', timestamp)}
      <h2>AI分析サマリー</h2>
      ${summary.summary ? `<p class="summary-copy">${escapeHtml(summary.summary)}</p>` : ''}
      ${summary.used_model ? `<p><strong>使用モデル:</strong> ${escapeHtml(summary.used_model)}</p>` : ''}
      ${summary.strongest_signal ? `<p><strong>最も強いシグナル:</strong> ${escapeHtml(summary.strongest_signal)}</p>` : ''}
      ${summary.practical_revision ? `<p><strong>実用的な修正案:</strong> ${escapeHtml(summary.practical_revision)}</p>` : ''}
      ${summary.risk_note ? `<p><strong>注意点:</strong> ${escapeHtml(summary.risk_note)}</p>` : ''}
      ${Array.isArray(summary.next_actions) ? `<ul>${summary.next_actions.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>` : ''}
    </section>
  `;
}

function reasonBlock(title, items) {
  return `
    <div class="reason-card">
      <h3>${title}</h3>
      <ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>
    </div>
  `;
}

function renderCategoryReason(reason) {
  return `
    <div class="reason-card">
      <h3>${escapeHtml(reason.title)}</h3>
      <p>${escapeHtml(reason.detail)}</p>
      <small>${escapeHtml(reason.example)}</small>
    </div>
  `;
}

function option(value, label, selected) {
  return `<option value="${value}" ${value === selected ? 'selected' : ''}>${label}</option>`;
}

function calculateOpportunityScore(cluster) {
  return clampScore(
    Math.round(
      (cluster.momentumScore + cluster.noveltyScore + cluster.confidenceScore + (100 - cluster.saturationScore)) / 4,
    ),
  );
}

function clampScore(value) {
  return Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
}

function providerCaption(status) {
  if (status.mode === 'openai') return 'OpenAIキーを検出しました。このキーで詳細分析します。';
  if (status.mode === 'gemini') return 'Geminiキーを検出しました。このキーで詳細分析します。';
  if (status.mode === 'unknown') return 'APIキー形式を判定できません。OpenAIまたはGeminiのキーを1つ入力してください。';
  return 'APIキーを入力すると分析を開始できます。';
}

function providerName(provider) {
  return provider === 'gemini' ? 'Gemini' : 'OpenAI';
}

function getReportProviderMode(mode) {
  return mode === 'openai' || mode === 'gemini' ? mode : 'public-web-rss';
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function escapeAttr(value) {
  return escapeHtml(value).replaceAll('`', '&#096;');
}

function escapeTextarea(value) {
  return escapeHtml(value);
}

function formatMultilineText(value) {
  return escapeHtml(value).replace(/\n/g, '<br>');
}

function stopCurrentWork() {
  mcpCurrent?.abort();
  aiOperations.stop();
  render();
}
