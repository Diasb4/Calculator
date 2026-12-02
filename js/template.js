const PRESET_QUERY_PARAM = 'p';
const LEGACY_PRESET_QUERY_PARAM = 'preset';
const PRESET_SECTIONS = [
    { key: 'assignments', listId: 'assignmentsList', weightId: 'assignmentsWeight' },
    { key: 'quizzes', listId: 'quizzesList', weightId: 'quizzesWeight' },
    { key: 'exams', listId: 'examsList', weightId: 'examsWeight' }
];
const MAX_PRESET_ITEMS_PER_SECTION = 50;
const MAX_PRESET_NAME_LENGTH = 80;
let targetTelemetryTimer = null;

function hasValidTemplateGrade() {
    return PRESET_SECTIONS.some(config => {
        const section = document.getElementById(config.listId);
        if (!section) return false;
        return Array.from(section.querySelectorAll('.component-grade')).some(input => {
            const raw = String(input.value || '').trim();
            if (raw === '') return false;
            const val = Number(raw);
            return Number.isFinite(val) && val >= 0 && val <= 100;
        });
    });
}

function trackTargetCalculation(debounce = false) {
    clearTimeout(targetTelemetryTimer);
    if (typeof window.trackCalculation !== 'function') return;
    if (debounce && !hasValidTemplateGrade()) return;
    if (debounce) {
        targetTelemetryTimer = setTimeout(() => {
            window.trackCalculation('target');
        }, 1200);
    } else {
        window.trackCalculation('target');
    }
}

// Добавление нового компонента
function addComponent(sectionId) {
    const section = document.getElementById(sectionId);
    const componentCount = section.querySelectorAll('.component-item').length + 1;

    const componentDiv = createComponentItem();
    const nameInput = componentDiv.querySelector('.component-name');
    nameInput.dataset.defaultKey = getComponentPrefix(sectionId);
    nameInput.dataset.defaultNumber = String(componentCount);
    section.appendChild(componentDiv);
    applyTranslations();
}

// Удаление компонента
function removeComponent(button) {
    const componentItem = button.parentElement;
    componentItem.remove();
    calculateAll({ track: false }); // Пересчет после удаления
}

// Получение префикса для имени компонента
function getComponentPrefix(sectionId) {
    switch (sectionId) {
        case 'assignmentsList': return 'assignment';
        case 'quizzesList': return 'quiz';
        case 'examsList': return 'exam';
        default: return 'component';
    }
}

function createComponentItem(name = '', grade = '') {
    const componentDiv = document.createElement('div');
    componentDiv.className = 'component-item';

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'component-name';
    nameInput.placeholder = name || getTranslation('component');
    nameInput.value = name;
    nameInput.maxLength = MAX_PRESET_NAME_LENGTH;

    const gradeInput = document.createElement('input');
    gradeInput.type = 'number';
    gradeInput.className = 'component-grade';
    gradeInput.dataset.translate = 'grade_range';
    gradeInput.dataset.translateType = 'placeholder';
    translateElement(gradeInput);
    gradeInput.min = '0';
    gradeInput.max = '100';
    gradeInput.value = grade;

    const removeButton = document.createElement('button');
    removeButton.className = 'remove-btn';
    removeButton.type = 'button';
    removeButton.textContent = '×';
    removeButton.dataset.translate = 'remove_item';
    removeButton.dataset.translateType = 'aria-label';
    translateElement(removeButton);
    removeButton.addEventListener('click', function () {
        removeComponent(this);
    });

    componentDiv.append(nameInput, gradeInput, removeButton);
    return componentDiv;
}

function encodePresetData(data) {
    const bytes = new TextEncoder().encode(JSON.stringify(data));
    let binary = '';

    bytes.forEach(byte => {
        binary += String.fromCharCode(byte);
    });

    return btoa(binary)
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');
}

function decodePresetData(encodedData) {
    let base64 = encodedData.replace(/-/g, '+').replace(/_/g, '/');

    while (base64.length % 4) {
        base64 += '=';
    }

    const binary = atob(base64);
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
}

function normalizeWeight(value, fallback = 0) {
    const parsedValue = parseInt(value, 10);

    if (Number.isNaN(parsedValue)) {
        return fallback;
    }

    return Math.min(100, Math.max(0, parsedValue));
}

function normalizePresetName(value, fallback = '') {
    if (typeof value !== 'string') {
        return fallback;
    }

    return value.trim().slice(0, MAX_PRESET_NAME_LENGTH) || fallback;
}

function collectPresetData() {
    return PRESET_SECTIONS.map(config => {
        const section = document.getElementById(config.listId);
        const items = Array.from(section.querySelectorAll('.component-item')).map(component => {
            const nameInput = component.querySelector('.component-name');
            return normalizePresetName(nameInput ? nameInput.value : '');
        }).slice(0, MAX_PRESET_ITEMS_PER_SECTION);

        return [
            normalizeWeight(document.getElementById(config.weightId).value),
            items
        ];
    });
}

function applyPresetData(presetData) {
    const sections = Array.isArray(presetData)
        ? presetData
        : PRESET_SECTIONS.map(config => {
            const sectionData = presetData && presetData.version === 1 && presetData.sections
                ? presetData.sections[config.key] || {}
                : {};

            return [
                sectionData.weight,
                Array.isArray(sectionData.items)
                    ? sectionData.items.map(item => item.name)
                    : []
            ];
        });

    if (!Array.isArray(sections) || sections.length === 0) {
        throw new Error('Unsupported preset format');
    }

    PRESET_SECTIONS.forEach((config, sectionIndex) => {
        const sectionData = Array.isArray(sections[sectionIndex]) ? sections[sectionIndex] : [];
        const list = document.getElementById(config.listId);
        const weightInput = document.getElementById(config.weightId);
        const items = Array.isArray(sectionData[1])
            ? sectionData[1].slice(0, MAX_PRESET_ITEMS_PER_SECTION)
            : [];

        weightInput.value = normalizeWeight(sectionData[0], normalizeWeight(weightInput.value));
        list.innerHTML = '';

        if (items.length === 0) {
            list.appendChild(createComponentItem(`${getTranslation(getComponentPrefix(config.listId))} 1`));
            return;
        }

        items.forEach((item, index) => {
            const fallbackName = `${getTranslation(getComponentPrefix(config.listId))} ${index + 1}`;
            const itemName = normalizePresetName(item, fallbackName);
            list.appendChild(createComponentItem(itemName));
        });
    });
}

function setPresetStatus(message, type = 'success') {
    const status = document.getElementById('presetStatus');

    if (!status) return;

    status.dataset.translate = message;
    translateElement(status);
    status.className = `preset-status ${type} show`;
}

function createPresetLink() {
    try {
        const presetData = collectPresetData();
        const encodedPreset = encodePresetData(presetData);
        const presetUrl = new URL(window.location.href);

        presetUrl.searchParams.delete(LEGACY_PRESET_QUERY_PARAM);
        presetUrl.searchParams.set(PRESET_QUERY_PARAM, encodedPreset);
        presetUrl.hash = '';

        document.getElementById('preset-link').value = presetUrl.toString();
        document.getElementById('presetLinkBox').classList.add('show');
        setPresetStatus('preset_saved');
    } catch (error) {
        setPresetStatus('preset_error', 'danger');
    }
}

function copyPresetLink() {
    const presetLinkInput = document.getElementById('preset-link');
    const presetLink = presetLinkInput.value;

    if (!presetLink) {
        createPresetLink();

        if (!presetLinkInput.value) {
            return;
        }
    }

    const linkToCopy = presetLinkInput.value;

    if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(linkToCopy)
            .then(() => setPresetStatus('link_copied'))
            .catch(copyPresetLinkFallback);
        return;
    }

    copyPresetLinkFallback();
}

function copyPresetLinkFallback() {
    const presetLinkInput = document.getElementById('preset-link');

    presetLinkInput.select();
    presetLinkInput.setSelectionRange(0, 99999);
    try {
        if (!document.execCommand('copy')) throw new Error('Copy failed');
        setPresetStatus('link_copied');
    } catch { setPresetStatus('copy_error', 'danger'); }
}

function loadPresetFromUrl() {
    const urlParams = new URLSearchParams(window.location.search);
    const encodedPreset = urlParams.get(PRESET_QUERY_PARAM) || urlParams.get(LEGACY_PRESET_QUERY_PARAM);

    if (!encodedPreset) return false;

    try {
        applyPresetData(decodePresetData(encodedPreset));
        setPresetStatus('preset_loaded');
        return true;
    } catch (error) {
        setPresetStatus('preset_invalid', 'danger');
        return false;
    }
}

function initializePresetControls() {
    const savePresetButton = document.getElementById('save-preset-btn');
    const copyPresetButton = document.getElementById('copy-preset-btn');

    if (savePresetButton) {
        savePresetButton.addEventListener('click', createPresetLink);
    }

    if (copyPresetButton) {
        copyPresetButton.addEventListener('click', copyPresetLink);
    }
}

function parseStrictWeight(raw) {
    const trimmed = String(raw ?? '').trim();
    if (trimmed === '') return NaN;
    const num = Number(trimmed);
    return Number.isFinite(num) && num >= 0 && num <= 100 ? num : NaN;
}

// Расчет всех результатов
function calculateAll(options = {}) {
    const isTrackable = !options || options.track !== false;
    const shouldDebounce = Boolean(options && options.debounce === true);

    // Проверка суммы весов (запрещаем отрицательные и некорректные веса)
    const assignmentsWeightEl = document.getElementById('assignmentsWeight');
    const quizzesWeightEl = document.getElementById('quizzesWeight');
    const examsWeightEl = document.getElementById('examsWeight');

    const assignmentsWeight = parseStrictWeight(assignmentsWeightEl.value);
    const quizzesWeight = parseStrictWeight(quizzesWeightEl.value);
    const examsWeight = parseStrictWeight(examsWeightEl.value);

    const weightError = document.getElementById('weightError');
    const currentWeightSpan = document.getElementById('currentWeight');

    const weightsInvalid = !Number.isFinite(assignmentsWeight) || !Number.isFinite(quizzesWeight) || !Number.isFinite(examsWeight);
    assignmentsWeightEl.style.borderColor = Number.isFinite(assignmentsWeight) ? '' : '#dc3545';
    quizzesWeightEl.style.borderColor = Number.isFinite(quizzesWeight) ? '' : '#dc3545';
    examsWeightEl.style.borderColor = Number.isFinite(examsWeight) ? '' : '#dc3545';

    if (weightsInvalid) {
        clearTimeout(targetTelemetryTimer);
        currentWeightSpan.textContent = '!';
        weightError.style.display = 'block';
        return;
    }

    const totalWeight = assignmentsWeight + quizzesWeight + examsWeight;

    if (totalWeight !== 100) {
        clearTimeout(targetTelemetryTimer);
        currentWeightSpan.textContent = totalWeight;
        weightError.style.display = 'block';
        return;
    } else {
        weightError.style.display = 'none';
    }

    // Проверка оценок компонентов на диапазон 0..100 и корректность числа
    let hasGradeError = false;
    let hasGrade = false;
    PRESET_SECTIONS.forEach(config => {
        const section = document.getElementById(config.listId);
        if (!section) return;
        section.querySelectorAll('.component-grade').forEach(gradeInput => {
            const raw = String(gradeInput.value || '').trim();
            if (raw === '') {
                gradeInput.style.borderColor = '';
                return;
            }
            hasGrade = true;
            const grade = Number(raw);
            if (!Number.isFinite(grade) || grade < 0 || grade > 100) {
                gradeInput.style.borderColor = '#dc3545';
                hasGradeError = true;
            } else {
                gradeInput.style.borderColor = '';
            }
        });
    });

    if (hasGradeError) {
        clearTimeout(targetTelemetryTimer);
        const resultDiv = document.getElementById('result');
        if (resultDiv) {
            resultDiv.className = 'result danger show';
            resultDiv.innerHTML = `<h2>${translationHTML('att_error')}</h2><p>${translationHTML('error_invalid')}</p>`;
        }
        return;
    }

    // Расчет по секциям
    const assignmentsTotal = calculateSection('assignmentsList', assignmentsWeight);
    const quizzesTotal = calculateSection('quizzesList', quizzesWeight);
    const examsTotal = calculateSection('examsList', examsWeight);

    // Общий результат
    const overallTotal = assignmentsTotal + quizzesTotal + examsTotal;

    // Обновление отображения
    document.getElementById('assignmentsTotal').innerHTML = `${translationHTML('assignments')} ${assignmentsTotal.toFixed(2)}`;
    document.getElementById('quizzesTotal').innerHTML = `${translationHTML('quizzes')} ${quizzesTotal.toFixed(2)}`;
    document.getElementById('examsTotal').innerHTML = `${translationHTML('exams')} ${examsTotal.toFixed(2)}`;
    document.getElementById('overallTotal').innerHTML = `${translationHTML('template_overall_result')} ${overallTotal.toFixed(2)}`;

    // Показ результата с оценкой
    if (hasGrade) {
        showResult(overallTotal);
    } else {
        const resultDiv = document.getElementById('result');
        resultDiv.className = 'result';
        resultDiv.textContent = '';
    }
    if (isTrackable) {
        trackTargetCalculation(shouldDebounce);
    }
}

// Расчет одной секции
function calculateSection(sectionId, sectionWeight) {
    const section = document.getElementById(sectionId);
    const components = section.querySelectorAll('.component-item');

    if (components.length === 0) return 0;

    let sectionTotal = 0;
    let validComponents = 0;

    components.forEach(component => {
        const gradeInput = component.querySelector('.component-grade');
        const raw = String(gradeInput.value || '').trim();
        if (raw === '') return;
        const grade = Number(raw);

        if (Number.isFinite(grade) && grade >= 0 && grade <= 100) {
            sectionTotal += grade;
            validComponents++;
        }
    });

    if (validComponents === 0) return 0;

    // Средняя оценка по секции, умноженная на вес секции
    const averageGrade = sectionTotal / validComponents;
    return averageGrade * (sectionWeight / 100);
}

// Показать итоговый результат
function showResult(totalScore) {
    const resultDiv = document.getElementById('result');

    let status, message, tier, seriousKey;

    if (totalScore >= 90) {
        status = 'success';
        tier = 'high';
        message = `${translationHTML('template_excellent')}`;
        seriousKey = 'template_excellent_comment';
    } else if (totalScore >= 70) {
        status = 'success';
        tier = 'good';
        message = `${translationHTML('template_good')}`;
        seriousKey = 'template_good_comment';
    } else if (totalScore >= 50) {
        status = 'warning';
        tier = 'pass';
        message = `${translationHTML('template_satisfactory')}`;
        seriousKey = 'template_satisfactory_comment';
    } else {
        status = 'danger';
        tier = 'fail';
        message = `${translationHTML('template_unsatisfactory')}`;
        seriousKey = 'template_unsatisfactory_comment';
    }

    const modeCommentHTML = (typeof getModeCommentHTML === 'function')
        ? getModeCommentHTML(`tmpl_${tier}`, {
            standard: [`tmpl_std_${tier}_1`, `tmpl_std_${tier}_2`],
            serious: [`tmpl_ser_${tier}_1`, `tmpl_ser_${tier}_2`],
            evil: [`tmpl_evil_${tier}_1`, `tmpl_evil_${tier}_2`, `tmpl_evil_${tier}_3`]
        }, 'template-spice')
        : `<p>${translationHTML(seriousKey)}</p>`;

    resultDiv.className = `result ${status} show`;
    resultDiv.innerHTML = `
                <h2>${message}</h2>
                ${modeCommentHTML}
                <p class="score">${translationHTML('template_overall_result')} ${totalScore.toFixed(2)}</p>
            `;
}

window.addEventListener('modeChanged', () => {
    const resultDiv = document.getElementById('result');
    if (resultDiv && resultDiv.classList.contains('show')) {
        calculateAll({ track: false });
    }
});

// Автоматический расчет при изменении оценок
document.addEventListener('input', function (e) {
    if (e.target.classList.contains('component-grade') ||
        e.target.classList.contains('weight-input')) {
        calculateAll({ track: true, debounce: true });
    }
});


// Инициализация - расчет при загрузке (без накрутки телеметрии)
document.addEventListener('DOMContentLoaded', function () {
    document.querySelectorAll('[data-add-component]').forEach(button => {
        const sectionId = button.dataset.addComponent;
        if (PRESET_SECTIONS.some(section => section.listId === sectionId)) {
            button.addEventListener('click', () => addComponent(sectionId));
        }
    });
    document.querySelectorAll('[data-action="remove-component"]').forEach(button => {
        button.addEventListener('click', () => removeComponent(button));
    });
    loadPresetFromUrl();
    initializePresetControls();
    document.getElementById('calculate-all-btn').addEventListener('click', function () {
        calculateAll({ track: true, debounce: false });
    });
    applyTranslations();
    calculateAll({ track: false });
});
