let mode = (typeof getCalcMode === 'function') ? getCalcMode() : 'standard';

function changeMode(newMode) {
    if (!['serious', 'standard', 'evil'].includes(newMode)) return;
    mode = newMode;
    if (typeof setCalcMode === 'function') {
        setCalcMode(newMode);
    } else {
        try {
            if (typeof localStorage !== 'undefined') localStorage.setItem('gm_mode', newMode);
        } catch {}
    }
    updateModeDisplay();
    closeModeDropdown();

    document.querySelectorAll('.mode-option').forEach(option => {
        option.setAttribute('aria-pressed', String(option.getAttribute('data-mode') === newMode));
    });

    const regmidVal = String(document.getElementById('regmid')?.value ?? '').trim();
    const regendVal = String(document.getElementById('regend')?.value ?? '').trim();
    const regtermVal = String(document.getElementById('regterm')?.value ?? '').trim();
    const resultDiv = document.getElementById('result');
    if (resultDiv && resultDiv.classList.contains('show') && (regtermVal !== '' || (regmidVal !== '' && regendVal !== ''))) {
        calculate();
        return;
    }

    const modeKeys = {
        serious: 'mode_serious_msg',
        standard: 'mode_standard_msg',
        evil: 'mode_evil_msg'
    };
    showComment(translationHTML(modeKeys[newMode]), 'warning');
}

function updateModeDisplay() {
    const display = document.getElementById('currentModeDisplay');
    const modeKeys = {
        serious: 'mode_serious',
        standard: 'mode_standard',
        evil: 'mode_evil'
    };
    const currentMode = getTranslation(modeKeys[mode]);
    display.textContent = `${getTranslation('current_mode')} ${currentMode}`;
}

function requiredExamScore(score, comment) {
    return `<p class="prediction-score">${score} <span>/ 100</span></p>` +
        (comment ? `<p class="prediction-comment">${comment}</p>` : '');
}

function showComment(text, type = 'warning') {
    const resultDiv = document.getElementById('result');
    resultDiv.className = `result ${type} show`;
    resultDiv.innerHTML = `<p>${text}</p>`;
}

// Функции для управления выпадающим меню
function toggleModeDropdown() {
    const dropdown = document.getElementById('modeDropdown');
    dropdown.classList.toggle('show');
}

function closeModeDropdown() {
    const dropdown = document.getElementById('modeDropdown');
    dropdown.classList.remove('show');
}

// Инициализация при загрузке страницы
document.addEventListener('DOMContentLoaded', function () {
    updateModeDisplay();
    document.querySelectorAll('.mode-option').forEach(option => {
        option.setAttribute('aria-pressed', String(option.getAttribute('data-mode') === mode));
    });

    // Обработчики для выпадающего меню режимов
    const modeToggle = document.getElementById('mode-toggle');
    const modeOptions = document.querySelectorAll('.mode-option');

    // Улучшенные обработчики для мобильных устройств
    modeToggle.addEventListener('click', function (e) {
        e.stopPropagation();
        toggleModeDropdown();
    });

    modeOptions.forEach(option => {
        option.addEventListener('click', function (e) {
            const newMode = this.getAttribute('data-mode');
            changeMode(newMode);
        });
        option.addEventListener('keydown', function (e) {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                const newMode = this.getAttribute('data-mode');
                changeMode(newMode);
            }
        });
    });

    // Закрытие выпадающего меню при клике вне его
    document.addEventListener('click', function () {
        closeModeDropdown();
    });

    // Предотвращение закрытия при клике на само меню
    const dropdown = document.getElementById('modeDropdown');
    if (dropdown) {
        dropdown.addEventListener('click', function (e) {
            e.stopPropagation();
        });
    }

    // Обработчик для кнопки расчета
    const calculateBtn = document.getElementById('calculate-btn');
    calculateBtn.addEventListener('click', calculate);


    // Обработчик нажатия Enter в полях ввода
    document.querySelectorAll('input').forEach(input => {
        input.addEventListener('keypress', function (e) {
            if (e.key === 'Enter') {
                calculate();
            }
        });
    });

    // Загрузка данных из share-ссылки если есть
    loadFromShareLink();

    // Обработчики для кнопок общего доступа
    const shareBtn = document.getElementById('share-btn');
    const copyLinkBtn = document.getElementById('copy-link-btn');

    if (shareBtn) shareBtn.addEventListener('click', createShareLink);
    if (copyLinkBtn) copyLinkBtn.addEventListener('click', copyShareLink);
});

// Кодирование данных для передачи в URL (Stateless Base64 URL-safe)
function encodeShareData(data) {
    const bytes = new TextEncoder().encode(JSON.stringify(data));
    let binary = '';
    bytes.forEach(byte => { binary += String.fromCharCode(byte); });
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function decodeShareData(encodedData) {
    if (!encodedData || typeof encodedData !== 'string') return null;
    try {
        let base64 = encodedData.replace(/-/g, '+').replace(/_/g, '/');
        while (base64.length % 4) { base64 += '='; }
        const binary = atob(base64);
        const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
        return JSON.parse(new TextDecoder().decode(bytes));
    } catch {
        return null;
    }
}

// Функция для создания ссылки общего доступа (Stateless URL)
function createShareLink() {
    const regmid = document.getElementById('regmid')?.value;
    const regend = document.getElementById('regend')?.value;
    const regterm = document.getElementById('regterm')?.value;
    const finalVal = document.getElementById('final')?.value;

    const shareData = {
        rm: regmid || undefined,
        re: regend || undefined,
        rt: regterm || undefined,
        f: finalVal || undefined,
        m: mode
    };

    const encoded = encodeShareData(shareData);
    const shareUrl = `${window.location.origin}${window.location.pathname}?d=${encoded}`;

    const linkInput = document.getElementById('share-link');
    const section = document.getElementById('shareSection');
    if (linkInput) linkInput.value = shareUrl;
    if (section) {
        section.style.display = 'block';
        if (typeof section.scrollIntoView === 'function') {
            section.scrollIntoView({ behavior: 'smooth' });
        }
    }

    showComment(translationHTML('share_created'), 'success');
}

// Функция для загрузки данных из ссылки
function loadFromShareLink() {
    const urlParams = new URLSearchParams(window.location.search);
    let shareData = null;

    const dParam = urlParams.get('d') || urlParams.get('data');
    if (dParam) {
        try {
            shareData = decodeShareData(dParam);
        } catch {
            shareData = null;
        }
        if (!shareData) {
            showComment(translationHTML('invalid_link'), 'danger');
            return false;
        }
    } else if (urlParams.has('rm') || urlParams.has('re') || urlParams.has('regmid') || urlParams.has('regend')) {
        shareData = {
            rm: urlParams.get('rm') || urlParams.get('regmid'),
            re: urlParams.get('re') || urlParams.get('regend'),
            rt: urlParams.get('rt') || urlParams.get('regterm'),
            f: urlParams.get('f') || urlParams.get('final'),
            m: urlParams.get('m') || urlParams.get('mode')
        };
    } else if (urlParams.has('share')) {
        showComment(translationHTML('invalid_link'), 'danger');
        return false;
    }

    if (!shareData) return false;

    const regmid = shareData.rm ?? shareData.regmid;
    const regend = shareData.re ?? shareData.regend;
    const regterm = shareData.rt ?? shareData.regterm;
    const finalVal = shareData.f ?? shareData.final;
    const modeVal = shareData.m ?? shareData.mode;

    const midEl = document.getElementById('regmid');
    const endEl = document.getElementById('regend');
    const termEl = document.getElementById('regterm');
    const finEl = document.getElementById('final');

    if (midEl && regmid !== undefined && regmid !== null && regmid !== '') midEl.value = String(regmid);
    if (endEl && regend !== undefined && regend !== null && regend !== '') endEl.value = String(regend);
    if (termEl && regterm !== undefined && regterm !== null && regterm !== '') termEl.value = String(regterm);
    if (finEl && finalVal !== undefined && finalVal !== null && finalVal !== '') finEl.value = String(finalVal);

    if (['serious', 'standard', 'evil'].includes(modeVal)) {
        changeMode(modeVal);
    }

    showComment(translationHTML('share_loaded'), 'success');

    const hasRegData = (regmid && regend) || regterm;
    if (hasRegData) {
        calculate();
    }

    return true;
}

// Функция для копирования ссылки в буфер обмена
function copyShareLink() {
    const shareLinkInput = document.getElementById('share-link');
    if (!shareLinkInput) return;
    shareLinkInput.select();
    if (shareLinkInput.setSelectionRange) shareLinkInput.setSelectionRange(0, 99999);

    if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(shareLinkInput.value).then(() => {
            showComment(translationHTML('link_copied'), 'success');
        }).catch(() => {
            try { document.execCommand('copy'); showComment(translationHTML('link_copied'), 'success'); } catch {}
        });
    } else {
        try { document.execCommand('copy'); showComment(translationHTML('link_copied'), 'success'); } catch {}
    }
}

// Функция для получения случайного перевода из набора ключей
function getRandomTranslation(keys) {
    const randomKey = keys[Math.floor(Math.random() * keys.length)];
    return getTranslation(randomKey);
}

// Функция для выбора случайного элемента без повтора подряд
const lastPickIndex = new Map();
function pick(arr, category = null) {
    if (!Array.isArray(arr) || arr.length === 0) return arr;
    if (arr.length === 1) return arr[0];
    const key = category || arr.join('|');
    const prev = lastPickIndex.get(key);
    let idx = Math.floor(Math.random() * arr.length);
    if (idx === prev) idx = (idx + 1) % arr.length;
    lastPickIndex.set(key, idx);
    return arr[idx];
}

function parseStrictNumber(raw) {
    const trimmed = String(raw ?? '').trim();
    if (trimmed === '') return null;
    return Number(trimmed);
}

function calcRequiredFinal(target, regScore) {
    return Math.ceil(Number(((target - regScore) / 0.4).toFixed(6)));
}

function calculate() {
    const regmid = parseStrictNumber(document.getElementById('regmid').value);
    const regend = parseStrictNumber(document.getElementById('regend').value);
    const regtermInput = document.getElementById('regterm').value;
    const regtermDirect = parseStrictNumber(regtermInput);
    const finalInput = String(document.getElementById('final').value ?? '').trim();
    const final = finalInput === '' ? 0 : parseStrictNumber(finalInput);
    const resultDiv = document.getElementById('result');

    // Создаем объект для перевода ключей в текст
    const commentTexts = {
        serious: {
            empty: [translationHTML('empty_msg_1'), translationHTML('empty_msg_2')],
            invalid: [translationHTML('invalid_msg_1'), translationHTML('invalid_msg_2')],
            pass: [translationHTML('pass_msg_1'), translationHTML('pass_msg_2')],
            fail: [translationHTML('serious_fail_1'), translationHTML('serious_fail_2')],
            scholarship: [translationHTML('serious_scholarship_1'), translationHTML('serious_scholarship_2')],
            highScholarship: [translationHTML('serious_high_scholarship_1'), translationHTML('serious_high_scholarship_2')],
            high: [translationHTML('serious_high_1'), translationHTML('serious_high_2')],
            alreadyFailed: [translationHTML('already_failed_1'), translationHTML('already_failed_2')],
            prediction: [translationHTML('prediction_msg_1'), translationHTML('prediction_msg_2')]
        },
        standard: {
            empty: [translationHTML('standard_empty_1'), translationHTML('standard_empty_2')],
            invalid: [translationHTML('standard_invalid_1'), translationHTML('standard_invalid_2')],
            pass: [translationHTML('standard_pass_1'), translationHTML('standard_pass_2'), translationHTML('standard_pass_3')],
            fail: [translationHTML('standard_fail_1'), translationHTML('standard_fail_2'), translationHTML('standard_fail_3')],
            scholarship: [translationHTML('standard_scholarship_1'), translationHTML('standard_scholarship_2'), translationHTML('standard_scholarship_3')],
            highScholarship: [translationHTML('standard_high_scholarship_1'), translationHTML('standard_high_scholarship_2'), translationHTML('standard_high_scholarship_3')],
            high: [translationHTML('standard_high_1'), translationHTML('standard_high_2'), translationHTML('standard_high_3')],
            alreadyFailed: [translationHTML('already_failed_1'), translationHTML('already_failed_2')],
            prediction: [translationHTML('prediction_msg_1'), translationHTML('prediction_msg_2')]
        },
        evil: {
            empty: [translationHTML('evil_empty_1'), translationHTML('evil_empty_2'), translationHTML('evil_empty_3')],
            invalid: [translationHTML('evil_invalid_1'), translationHTML('evil_invalid_2'), translationHTML('evil_invalid_3')],
            pass: [translationHTML('evil_pass_1'), translationHTML('evil_pass_2'), translationHTML('evil_pass_3'), translationHTML('evil_pass_4')],
            fail: [translationHTML('evil_fail_1'), translationHTML('evil_fail_2'), translationHTML('evil_fail_3'), translationHTML('evil_fail_4')],
            scholarship: [translationHTML('evil_scholarship_1'), translationHTML('evil_scholarship_2'), translationHTML('evil_scholarship_3'), translationHTML('evil_scholarship_4')],
            highScholarship: [translationHTML('evil_high_scholarship_1'), translationHTML('evil_high_scholarship_2'), translationHTML('evil_high_scholarship_3'), translationHTML('evil_high_scholarship_4')],
            high: [translationHTML('evil_high_1'), translationHTML('evil_high_2'), translationHTML('evil_high_3')],
            alreadyFailed: [translationHTML('evil_already_failed_1'), translationHTML('evil_already_failed_2'), translationHTML('evil_already_failed_3')],
            prediction: [translationHTML('prediction_msg_1'), translationHTML('prediction_msg_2')]
        }
    };

    // Определяем РегТерм - либо напрямую, либо вычисляем из РегМида и РегЭнда
    let regterm;
    let regtermSource = "";

    if (regtermDirect !== null) {
        // Проверяем валидность прямого ввода РегТерма (без молчаливого отката при NaN)
        if (!Number.isFinite(regtermDirect) || regtermDirect < 0 || regtermDirect > 100) {
            resultDiv.className = 'result danger show';
            resultDiv.innerHTML = `<h2>${translationHTML('att_error')}</h2><p>${translationHTML('regterm_invalid')}</p>`;
            return;
        }
        // Если дополнительно введены РегМид/РегЭнд, они также должны быть в диапазоне 0..100
        if ((regmid !== null && (!Number.isFinite(regmid) || regmid < 0 || regmid > 100)) ||
            (regend !== null && (!Number.isFinite(regend) || regend < 0 || regend > 100))) {
            resultDiv.className = 'result danger show';
            resultDiv.innerHTML = `<h2>${translationHTML('att_error')}</h2><p>${pick(commentTexts[mode].invalid)}</p>`;
            return;
        }
        regterm = regtermDirect;
        regtermSource = getTranslation('regterm_direct_input');
    } else {
        // Вычисляем РегТерм из РегМида и РегЭнда
        if (regmid === null || regend === null) {
            resultDiv.className = 'result danger show';
            resultDiv.innerHTML = `<h2>${translationHTML('att_error')}</h2><p>${pick(commentTexts[mode].empty)}</p>`;
            return;
        }

        if (!Number.isFinite(regmid) || !Number.isFinite(regend) || regmid < 0 || regmid > 100 || regend < 0 || regend > 100) {
            resultDiv.className = 'result danger show';
            resultDiv.innerHTML = `<h2>${translationHTML('att_error')}</h2><p>${pick(commentTexts[mode].invalid)}</p>`;
            return;
        }

        regterm = (regmid + regend) / 2;
        regtermSource = getTranslation('regterm_calculated');
    }

    if (finalInput !== '' && (!Number.isFinite(final) || final < 0 || final > 100)) {
        resultDiv.className = 'result danger show';
        resultDiv.innerHTML = `<h2>${translationHTML('att_error')}</h2><p>${translationHTML('error_invalid')}</p>`;
        return;
    }

    // Режим прогноза
    if (finalInput === '') {
        let predictionHTML = `<h2>${pick(commentTexts[mode].prediction)}</h2>`;
        predictionHTML += `<p><strong>${translationHTML('regterm_display', {value: regterm.toFixed(2), source: ''})} ${translationHTML(regtermDirect !== null ? 'regterm_direct_input' : 'regterm_calculated')}</strong></p>`;

        // Проверка критических условий (в т.ч. если regmid/regend заполнены вместе с regtermDirect)
        if (regmid !== null && regmid < 25) {
            resultDiv.className = 'result danger show';
            const msgKey = mode === 'evil'
                ? 'regmid_below_25'
                : mode === 'serious'
                    ? 'regmid_below_minimum'
                    : 'regmid_below_25_standard';
            const msg = translationHTML(msgKey);
            predictionHTML += `<p>${msg}</p><p><strong>${pick(commentTexts[mode].alreadyFailed)}</strong></p>`;
            resultDiv.innerHTML = predictionHTML;
            return;
        }

        if (regend !== null && regend < 25) {
            resultDiv.className = 'result danger show';
            const msgKey = mode === 'evil'
                ? 'regend_below_25_evil'
                : mode === 'serious'
                    ? 'regend_below_25_serious'
                    : 'regend_below_25_standard';
            const msg = translationHTML(msgKey);
            predictionHTML += `<p>${msg}</p><p><strong>${pick(commentTexts[mode].alreadyFailed)}</strong></p>`;
            resultDiv.innerHTML = predictionHTML;
            return;
        }

        if (regterm < 50) {
            resultDiv.className = 'result danger show';
            const msgKey = mode === 'evil'
                ? 'regterm_below_50'
                : mode === 'serious'
                    ? 'regterm_below_50_serious'
                    : 'regterm_below_50_standard';
            const msg = translationHTML(msgKey);
            predictionHTML += `<p>${msg}</p><p><strong>${pick(commentTexts[mode].alreadyFailed)}</strong></p>`;
            resultDiv.innerHTML = predictionHTML;
            return;
        }

        // Расчёт необходимых баллов
        let regScore;
        if (regtermDirect !== null) {
            // Если РегТерм введён напрямую, используем его для расчёта
            regScore = regterm * 0.6; // 30% + 30% = 60%
        } else {
            // Если РегТерм вычислен, используем исходные компоненты
            regScore = (regmid * 0.3) + (regend * 0.3);
        }

        // Для прохода (Total >= 50 и Final >= 50)
        const minForPass = Math.max(50, calcRequiredFinal(50, regScore));

        // Для обычной стипендии (Total >= 70)
        const minForScholarship = calcRequiredFinal(70, regScore);

        // Для повышенной стипендии (Total >= 90)
        const minForHighScholarship = calcRequiredFinal(90, regScore);

        resultDiv.className = 'result show';

        predictionHTML += '<div class="prediction-block">';

        // Для прохода
        predictionHTML += `<section><h3>${translationHTML('for_pass')}</h3>`;
        if (minForPass <= 100) {
            let passComment = '';
            if (mode === 'evil') {
                if (minForPass >= 90) passComment = pick([translationHTML('evil_pass_comment_hard'), translationHTML('fc_pass_hard_evil_2'), translationHTML('fc_pass_hard_evil_3')], 'fc_pass_evil_hard');
                else if (minForPass >= 70) passComment = pick([translationHTML('evil_pass_comment_medium'), translationHTML('fc_pass_hard_evil_2'), translationHTML('fc_pass_hard_evil_3')], 'fc_pass_evil_med');
                else passComment = pick([translationHTML('evil_pass_comment_easy'), translationHTML('fc_pass_evil_2'), translationHTML('fc_pass_evil_3')], 'fc_pass_evil_easy');
            } else if (mode === 'serious') {
                passComment = pick([translationHTML('fc_pass_ser_1'), translationHTML('fc_pass_ser_2')], 'fc_pass_ser');
            } else {
                if (minForPass >= 90) passComment = pick([translationHTML('standard_pass_comment_hard'), translationHTML('standard_pass_comment_medium')], 'fc_pass_std_hard');
                else if (minForPass >= 70) passComment = pick([translationHTML('standard_pass_comment_medium'), translationHTML('fc_pass_std_2')], 'fc_pass_std_med');
                else passComment = pick([translationHTML('standard_pass_comment_easy'), translationHTML('fc_pass_std_2'), translationHTML('fc_pass_std_3')], 'fc_pass_std_easy');
            }
            predictionHTML += requiredExamScore(minForPass, passComment);
        } else {
            predictionHTML += `<p>${translationHTML('impossible_pass', {value: String(minForPass)})}</p>`;
        }

        predictionHTML += '</section>';

        // Для обычной стипендии
        predictionHTML += `<section><h3>${translationHTML('for_regular_scholarship')}</h3>`;
        if (minForScholarship <= 100) {
            let schComment = '';
            if (mode === 'evil') {
                if (minForScholarship >= 95) schComment = pick([translationHTML('evil_scholarship_comment_fantasy'), translationHTML('fc_sch_evil_hard_2'), translationHTML('fc_sch_evil_hard_3')], 'fc_sch_evil_fan');
                else if (minForScholarship >= 80) schComment = pick([translationHTML('evil_scholarship_comment_hard'), translationHTML('fc_sch_evil_hard_2'), translationHTML('fc_sch_evil_hard_3')], 'fc_sch_evil_hard');
                else if (minForScholarship >= 65) schComment = pick([translationHTML('evil_scholarship_comment_medium'), translationHTML('fc_sch_evil_med_2'), translationHTML('fc_sch_evil_med_3')], 'fc_sch_evil_med');
                else schComment = pick([translationHTML('evil_scholarship_comment_easy'), translationHTML('fc_sch_evil_easy_2'), translationHTML('fc_sch_evil_easy_3')], 'fc_sch_evil_easy');
            } else if (mode === 'serious') {
                schComment = pick([translationHTML('fc_sch_ser_1'), translationHTML('fc_sch_ser_2')], 'fc_sch_ser');
            } else {
                if (minForScholarship >= 95) schComment = pick([translationHTML('standard_scholarship_comment_hard'), translationHTML('standard_scholarship_comment_medium')], 'fc_sch_std_hard');
                else if (minForScholarship >= 80) schComment = pick([translationHTML('standard_scholarship_comment_medium'), translationHTML('fc_sch_std_2')], 'fc_sch_std_med');
                else schComment = pick([translationHTML('standard_scholarship_comment_easy'), translationHTML('fc_sch_std_2'), translationHTML('fc_sch_std_3')], 'fc_sch_std_easy');
            }
            predictionHTML += requiredExamScore(Math.max(50, minForScholarship), schComment);
        } else {
            const impossibleMsgKey = mode === 'evil'
                ? 'impossible_scholarship_evil'
                : 'impossible_scholarship_standard';
            const impossibleMsg = translationHTML(impossibleMsgKey);
            predictionHTML += `<p>${impossibleMsg}</p>`;
        }

        predictionHTML += '</section>';

        // Для повышенной стипендии
        predictionHTML += `<section><h3>${translationHTML('for_high_scholarship')}</h3>`;
        if (minForHighScholarship <= 100) {
            let highSchComment = '';
            if (mode === 'evil') {
                if (minForHighScholarship >= 95) highSchComment = pick([translationHTML('evil_high_scholarship_comment_fantasy'), translationHTML('fc_sch_evil_hard_2'), translationHTML('fc_sch_evil_hard_3')], 'fc_high_evil_fan');
                else if (minForHighScholarship >= 85) highSchComment = pick([translationHTML('evil_high_scholarship_comment_hard'), translationHTML('fc_sch_evil_hard_2'), translationHTML('fc_sch_evil_hard_3')], 'fc_high_evil_hard');
                else highSchComment = pick([translationHTML('evil_high_scholarship_comment_easy'), translationHTML('fc_sch_evil_easy_2'), translationHTML('fc_sch_evil_easy_3')], 'fc_high_evil_easy');
            } else if (mode === 'serious') {
                if (minForHighScholarship >= 95) highSchComment = translationHTML('serious_scholarship_comment_hard');
                else if (minForHighScholarship >= 85) highSchComment = translationHTML('serious_scholarship_comment_medium');
                else highSchComment = translationHTML('serious_scholarship_comment_easy');
            } else {
                if (minForHighScholarship >= 95) highSchComment = pick([translationHTML('high_comment_hard'), translationHTML('standard_high_scholarship_comment_hard')], 'fc_high_std_hard');
                else if (minForHighScholarship >= 85) highSchComment = pick([translationHTML('standard_pass_comment_hard'), translationHTML('standard_high_scholarship_comment_medium')], 'fc_high_std_med');
                else highSchComment = pick([translationHTML('high_comment_easy'), translationHTML('standard_high_scholarship_comment_easy')], 'fc_high_std_easy');
            }
            predictionHTML += requiredExamScore(Math.max(50, minForHighScholarship), highSchComment);
        } else {
            const impossibleHighMsg = mode === 'evil'
                ? pick([translationHTML('evil_impossible_high'), translationHTML('fc_high_imp_evil_2'), translationHTML('fc_high_imp_evil_3')], 'fc_high_imp_evil')
                : mode === 'serious'
                    ? pick([translationHTML('serious_impossible_high'), translationHTML('fc_high_imp_ser_2')], 'fc_high_imp_ser')
                    : pick([translationHTML('high_impossible'), translationHTML('fc_high_imp_std_2')], 'fc_high_imp_std');
            predictionHTML += `<p>${impossibleHighMsg}</p>`;
        }

        predictionHTML += `</section></div><p class="scholarship-note">${translationHTML('course_scholarship_note')}</p>`;

        if (mode === 'evil') {
            if (regterm < 70) {
                predictionHTML += `<p>${pick([translationHTML('evil_tip_study'), translationHTML('fc_tip_study_2'), translationHTML('fc_tip_study_3')], 'fc_tip_study')}</p>`;
            } else {
                predictionHTML += `<p>${pick([translationHTML('evil_tip_lucky'), translationHTML('fc_tip_lucky_2'), translationHTML('fc_tip_lucky_3')], 'fc_tip_lucky')}</p>`;
            }
        }

        resultDiv.innerHTML = predictionHTML;
        if (typeof window.trackCalculation === 'function') {
            window.trackCalculation('total');
        }
        return;
    }

    // Обычный расчёт с реальным файналом
    let total;
    if (regtermDirect !== null) {
        // Если РегТерм введён напрямую
        total = (regterm * 0.6) + (final * 0.4);
    } else {
        // Если РегТерм вычислен из РегМида и РегЭнда
        total = (regmid * 0.3) + (regend * 0.3) + (final * 0.4);
    }

    let status = 'success';
    let message = '';
    let comment = "";

    // Проверка условий сдачи
    let failed = false;

    if ((regmid !== null && regmid < 25) || (regend !== null && regend < 25)) {
        failed = true;
    }

    if (regterm < 50 || final < 25 || total < 50 || failed) {
        status = 'danger';
        message = `<h2>${translationHTML('failed_title')}</h2>`;
        comment = pick(commentTexts[mode].fail);
    } else if (final >= 25 && final < 50) {
        status = 'warning';
        message = `<h2>${translationHTML('retake_title')}</h2>`;
        if (mode === 'evil') {
            comment = pick([
                translationHTML('retake_evil'),
                translationHTML('retake_evil_2'),
                translationHTML('retake_evil_3')
            ], 'retake_evil');
        } else if (mode === 'serious') {
            comment = translationHTML('retake_serious');
        } else {
            comment = translationHTML('retake_standard');
        }
    } else if (total < 70) {
        status = 'warning';
        message = `<h2>${translationHTML('pass_title')}</h2>`;
        comment = pick(commentTexts[mode].pass);
    } else if (total >= 90) {
        status = 'success';
        message = `<h2>${translationHTML('high_scholarship_title')}</h2>`;
        comment = pick(commentTexts[mode].highScholarship);
    } else if (total >= 70) {
        status = 'success';
        message = `<h2>${translationHTML('scholarship_title')}</h2>`;
        comment = pick(commentTexts[mode].scholarship);
    }

    const regtermText = translationHTML('regterm_display', {value: regterm.toFixed(2), source: ''});

    // Объясняем причину недопуска, чтобы РегТерм не маскировал РегМид/РегЭнд < 25
    let reasonHTML = '';
    if (status === 'danger') {
        const reasonKey = (key, evil, serious, standard) => (mode === 'evil' ? evil : mode === 'serious' ? serious : standard);
        if (regmid !== null && regmid < 25) {
            reasonHTML = `<p>${translationHTML(reasonKey('mid', 'regmid_below_25', 'regmid_below_minimum', 'regmid_below_25_standard'))}</p>`;
        } else if (regend !== null && regend < 25) {
            reasonHTML = `<p>${translationHTML(reasonKey('end', 'regend_below_25_evil', 'regend_below_25_serious', 'regend_below_25_standard'))}</p>`;
        } else if (regterm < 50) {
            reasonHTML = `<p>${translationHTML(reasonKey('term', 'regterm_below_50', 'regterm_below_50_serious', 'regterm_below_50_standard'))}</p>`;
        }
    }

    resultDiv.className = `result ${status} show`;
    resultDiv.innerHTML = message + `
        <div class="grade-result-score">${total.toFixed(2)} <span>/ 100</span></div>
        ${reasonHTML}
        <p>${comment}</p>
        <p>${regtermText}</p>
        ${status === 'success' ? `<p class="scholarship-note">${translationHTML('course_scholarship_note')}</p>` : ''}
    `;
    if (typeof window.trackCalculation === 'function') {
        window.trackCalculation('total');
    }
}
