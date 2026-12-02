// js/tracker.js - Multi-Subject Scholarship & Grade Tracker

/**
 * Probability model for scoring a target grade (0-100) on final exam.
 * Clamped by minimum pass threshold (50) and max score (100).
 */
function estimateFinalProbability(needScore, isAdmitted = true) {
    if (!isAdmitted || needScore > 100) return 0.0;
    if (needScore <= 50) return 0.98;

    // Piecewise estimation of final exam score probability
    if (needScore <= 60) {
        return 0.98 - ((needScore - 50) / 10) * 0.08; // 98% -> 90%
    } else if (needScore <= 70) {
        return 0.90 - ((needScore - 60) / 10) * 0.12; // 90% -> 78%
    } else if (needScore <= 80) {
        return 0.78 - ((needScore - 70) / 10) * 0.18; // 78% -> 60%
    } else if (needScore <= 85) {
        return 0.60 - ((needScore - 80) / 5) * 0.15;  // 60% -> 45%
    } else if (needScore <= 90) {
        return 0.45 - ((needScore - 85) / 5) * 0.15;  // 45% -> 30%
    } else if (needScore <= 95) {
        return 0.30 - ((needScore - 90) / 5) * 0.18;  // 30% -> 12%
    } else {
        return 0.12 - ((needScore - 95) / 5) * 0.09;  // 12% -> 3%
    }
}

function calcRequiredFinal(target, regScore) {
    return Math.ceil(Number(((target - regScore) / 0.4).toFixed(6)));
}

function parseScoreField(raw) {
    if (raw === null || raw === undefined) {
        return { provided: false, value: null, invalid: false };
    }
    const trimmed = String(raw).trim();
    if (trimmed === '') {
        return { provided: false, value: null, invalid: false };
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0 || num > 100) {
        return { provided: true, value: num, invalid: true };
    }
    return { provided: true, value: num, invalid: false };
}

/**
 * Evaluates a single subject
 */
function evaluateSubject(sub) {
    const rmParsed = parseScoreField(sub && sub.regmid);
    const reParsed = parseScoreField(sub && sub.regend);
    const finalParsed = parseScoreField(sub && sub.final);

    if (rmParsed.invalid || reParsed.invalid || finalParsed.invalid) {
        return {
            valid: false,
            invalidRange: true,
            name: (sub && sub.name) || '',
            regmid: rmParsed.value,
            regend: reParsed.value,
            final: finalParsed.value,
            regterm: 0,
            isAdmitted: false,
            prob70: 0.0,
            prob90: 0.0,
            need70: Infinity,
            need90: Infinity,
            hasFinal: false,
            total: 0
        };
    }

    if (!rmParsed.provided && !reParsed.provided) {
        return {
            valid: false,
            name: (sub && sub.name) || '',
            regterm: 0,
            isAdmitted: true,
            prob70: 1.0,
            prob90: 1.0,
            need70: 50,
            need90: 50,
            hasFinal: false,
            total: 0
        };
    }

    // Partial input (only regmid or only regend entered): wait for both before computing admission/odds
    if (!rmParsed.provided || !reParsed.provided) {
        return {
            valid: false,
            partial: true,
            name: (sub && sub.name) || '',
            regmid: rmParsed.value,
            regend: reParsed.value,
            final: finalParsed.value,
            regterm: 0,
            isAdmitted: true,
            prob70: 1.0,
            prob90: 1.0,
            need70: 50,
            need90: 50,
            hasFinal: false,
            total: 0
        };
    }

    const regmid = rmParsed.value;
    const regend = reParsed.value;
    const finalVal = finalParsed.provided ? finalParsed.value : null;
    const regterm = (regmid + regend) / 2;
    const regScore = (regmid * 0.3) + (regend * 0.3);

    // Admission rules
    let isAdmitted = true;
    let blockedReason = '';
    if (regmid < 25) {
        isAdmitted = false;
        blockedReason = 'РегМид < 25';
    } else if (regend < 25) {
        isAdmitted = false;
        blockedReason = 'РегЭнд < 25';
    } else if (regterm < 50) {
        isAdmitted = false;
        blockedReason = 'РегТерм < 50';
    }

    if (!isAdmitted) {
        return {
            valid: true,
            name: sub.name || '',
            regmid,
            regend,
            regterm,
            regScore,
            isAdmitted: false,
            blockedReason,
            hasFinal: finalVal !== null,
            total: finalVal !== null ? (regScore + finalVal * 0.4) : regScore,
            need70: Infinity,
            need90: Infinity,
            prob70: 0.0,
            prob90: 0.0
        };
    }

    if (finalVal !== null) {
        const total = regScore + (finalVal * 0.4);
        const passedCourse = finalVal >= 50 && total >= 50;
        const reached70 = passedCourse && total >= 70;
        const reached90 = passedCourse && total >= 90;

        return {
            valid: true,
            name: sub.name || '',
            regmid,
            regend,
            regterm,
            regScore,
            isAdmitted: true,
            hasFinal: true,
            final: finalVal,
            total,
            need70: finalVal,
            need90: finalVal,
            prob70: reached70 ? 1.0 : 0.0,
            prob90: reached90 ? 1.0 : 0.0
        };
    }

    // Prediction mode
    const need70 = Math.max(50, calcRequiredFinal(70, regScore));
    const need90 = Math.max(50, calcRequiredFinal(90, regScore));
    const rawNeed70 = (70 - regScore) / 0.4;
    const rawNeed90 = (90 - regScore) / 0.4;

    const prob70 = estimateFinalProbability(need70, isAdmitted);
    const prob90 = estimateFinalProbability(need90, isAdmitted);

    return {
        valid: true,
        name: sub.name || '',
        regmid,
        regend,
        regterm,
        regScore,
        isAdmitted: true,
        hasFinal: false,
        need70,
        need90,
        rawNeed70,
        rawNeed90,
        prob70,
        prob90
    };
}

/**
 * Calculates overall scholarship chances for an array of subjects
 */
function calculateOverallScholarshipOdds(subjects) {
    if (!Array.isArray(subjects) || subjects.length === 0) {
        return {
            subjectsCount: 0,
            prob70Percent: 0,
            prob90Percent: 0,
            verdictKey: 'tracker_empty_list',
            bottleneck: null,
            results: []
        };
    }

    const results = subjects.map(s => evaluateSubject(s));
    const activeResults = results.filter(r => r.valid);

    if (activeResults.length === 0) {
        return {
            subjectsCount: 0,
            prob70Percent: 0,
            prob90Percent: 0,
            verdictKey: 'tracker_empty_list',
            bottleneck: null,
            results
        };
    }

    // Joint probability = product of all probabilities
    let joint70 = 1.0;
    let joint90 = 1.0;
    let bottleneck = null;
    let minProb = 1.0;

    for (let i = 0; i < activeResults.length; i++) {
        const item = activeResults[i];
        joint70 *= item.prob70;
        joint90 *= item.prob90;

        if (item.prob70 < minProb) {
            minProb = item.prob70;
            bottleneck = item;
        }
    }

    const prob70Percent = Math.round(joint70 * 100);
    const prob90Percent = Math.round(joint90 * 100);

    let verdictKey = 'tracker_verdict_high';
    if (prob70Percent === 0) {
        verdictKey = 'tracker_verdict_lost';
    } else if (prob70Percent < 45) {
        verdictKey = 'tracker_verdict_warning';
    } else if (prob70Percent < 80) {
        verdictKey = 'tracker_verdict_good';
    }

    return {
        subjectsCount: activeResults.length,
        prob70Percent,
        prob90Percent,
        verdictKey,
        bottleneck: minProb < 0.95 ? bottleneck : null,
        results
    };
}

/**
 * Parses LMS / Telegram gradebook output into structured subjects
 * Supports format with "Register Midterm -> XX", "Register Endterm -> YY", "Teacher: ..."
 */
function parseLmsGradeText(text) {
    if (!text || typeof text !== 'string') return [];
    const results = [];
    const allLines = text.split(/\r?\n/);
    const rmIndices = [];

    for (let i = 0; i < allLines.length; i++) {
        if (/Register\s*Midterm/i.test(allLines[i])) rmIndices.push(i);
    }
    if (rmIndices.length === 0) return [];

    const registerLineRegex = /Register\s*(?:Midterm|Endterm|Term|Final)/i;
    const blocks = [];
    for (let k = 0; k < rmIndices.length; k++) {
        let start = 0;
        if (k > 0) {
            start = rmIndices[k - 1] + 1;
            for (let j = rmIndices[k] - 1; j > rmIndices[k - 1]; j--) {
                if (registerLineRegex.test(allLines[j])) {
                    start = j + 1;
                    break;
                }
            }
        }
        let end = allLines.length;
        if (k < rmIndices.length - 1) {
            end = rmIndices[k + 1];
            for (let j = rmIndices[k + 1] - 1; j > rmIndices[k]; j--) {
                if (registerLineRegex.test(allLines[j])) {
                    end = j + 1;
                    break;
                }
            }
        }
        blocks.push(allLines.slice(start, end).join('\n'));
    }

    for (const block of blocks) {
        const rmMatch = block.match(/Register\s*Midterm\s*[-–—>:\s]+(-?\d+(?:\.\d+)?)/i);
        const reMatch = block.match(/Register\s*Endterm\s*[-–—>:\s]+(-?\d+(?:\.\d+)?)/i);
        if (!rmMatch && !reMatch) continue;

        const teacherMatch = block.match(/Teacher\s*[:\-]\s*([^\r\n]+)/i);
        const teacher = teacherMatch ? teacherMatch[1].trim() : '';

        const lines = block.split(/\r?\n/).map(s => s.trim());
        let name = '';
        const teacherIdx = lines.findIndex(l => /^Teacher\s*:/i.test(l));
        if (teacherIdx > 0) {
            for (let i = teacherIdx - 1; i >= 0; i--) {
                if (lines[i] && !lines[i].startsWith('/')) {
                    name = lines[i];
                    break;
                }
            }
        }
        if (!name) {
            const rmIdx = lines.findIndex(l => /Register\s*Midterm/i.test(l));
            if (rmIdx > 0) {
                for (let i = rmIdx - 1; i >= 0; i--) {
                    if (lines[i] && !lines[i].startsWith('/') && !lines[i].startsWith('Teacher') && !lines[i].startsWith('Attendance')) {
                        name = lines[i];
                        break;
                    }
                }
            }
        }

        const rm = rmMatch ? parseFloat(rmMatch[1]) : 0;
        const re = reMatch ? parseFloat(reMatch[1]) : 0;
        if (rm < 0 || rm > 100 || re < 0 || re > 100) continue;
        const rfMatch = block.match(/Register\s*Final\s*[-–—>:\s]+(-?\d+(?:\.\d+)?)/i);
        const rfVal = rfMatch ? parseFloat(rfMatch[1]) : null;
        const final = (rfVal !== null && rfVal > 0 && rfVal <= 100) ? rfVal : '';

        results.push({
            id: 'sub_' + Math.random().toString(36).substring(2, 9),
            name: name || 'Subject',
            teacher,
            regmid: rm,
            regend: re,
            final
        });
    }
    return results;
}

// Browser UI Controller
if (typeof window !== 'undefined') {
    const STORAGE_KEY = 'grademaster_tracker_data';

    const defaultSubjectNames = [
        'Advanced Mathematics',
        'Data Structures & Algorithms',
        'Computer Systems Architecture',
        'Academic English',
        'Database Management Systems',
        'Operating Systems'
    ];

    let subjectsState = [];
    let trackerTelemetryTimer = null;

    function scheduleTrackerCalculationTelemetry() {
        clearTimeout(trackerTelemetryTimer);
        if (typeof window.trackCalculation !== 'function') return;
        const odds = calculateOverallScholarshipOdds(subjectsState);
        if (!odds || odds.subjectsCount === 0) return;
        trackerTelemetryTimer = setTimeout(() => {
            window.trackCalculation('tracker');
        }, 1200);
    }

    function saveState() {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(subjectsState));
        } catch {
            // LocalStorage might be disabled or full
        }
    }

    function loadState() {
        // First check URL query parameter
        const urlParams = new URLSearchParams(window.location.search);
        const encoded = urlParams.get('tracker');
        if (encoded) {
            try {
                let base64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
                while (base64.length % 4) { base64 += '='; }
                const binary = atob(base64);
                const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
                const parsed = JSON.parse(new TextDecoder().decode(bytes));
                if (Array.isArray(parsed) && parsed.length > 0) {
                    subjectsState = parsed;
                    return;
                }
            } catch (err) {
                console.warn('Invalid tracker URL parameter:', err);
            }
        }

        // Otherwise load from LocalStorage
        try {
            const saved = localStorage.getItem(STORAGE_KEY);
            if (saved) {
                const parsed = JSON.parse(saved);
                if (Array.isArray(parsed) && parsed.length > 0) {
                    subjectsState = parsed;
                    return;
                }
            }
        } catch {
            // fallback
        }

        // Default: 6 empty subjects
        populateDefaultSubjects(false);
    }

    function populateDefaultSubjects(triggerSave = true) {
        subjectsState = defaultSubjectNames.map(name => ({
            id: 'sub_' + Math.random().toString(36).substring(2, 9),
            name: name,
            regmid: '',
            regend: '',
            final: ''
        }));
        if (triggerSave) saveState();
    }

    function addSubject(name = '') {
        const index = subjectsState.length + 1;
        subjectsState.push({
            id: 'sub_' + Math.random().toString(36).substring(2, 9),
            name: name || (getTranslation('subject') + ' ' + index),
            regmid: '',
            regend: '',
            final: ''
        });
        saveState();
        render();
    }

    function removeSubject(id) {
        subjectsState = subjectsState.filter(s => s.id !== id);
        saveState();
        render();
    }

    function clearAll() {
        if (confirm(getTranslation('tracker_clear') + '?')) {
            subjectsState = [];
            saveState();
            render();
        }
    }

    function shareTracker() {
        try {
            const bytes = new TextEncoder().encode(JSON.stringify(subjectsState));
            let binary = '';
            bytes.forEach(byte => { binary += String.fromCharCode(byte); });
            const encoded = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
            const shareUrl = `${window.location.origin}${window.location.pathname}?tracker=${encoded}`;

            navigator.clipboard.writeText(shareUrl).then(() => {
                showToast(getTranslation('tracker_link_copied'));
            }).catch(() => {
                prompt('Скопируйте ссылку:', shareUrl);
            });
        } catch {
            alert('Ошибка создания ссылки');
        }
    }

    function showToast(msg) {
        let toast = document.getElementById('shareToast');
        if (!toast) {
            toast = document.createElement('div');
            toast.id = 'shareToast';
            toast.className = 'share-toast';
            document.body.appendChild(toast);
        }
        toast.textContent = msg;
        toast.classList.add('show');
        setTimeout(() => toast.classList.remove('show'), 3000);
    }

    function renderMetrics(evalResult) {
        let footerHTML = '';
        if (evalResult.invalidRange) {
            footerHTML = `
                <div class="subject-metrics-footer">
                    <div><span class="metric-pill pill-blocked">✕ ${escapeHTML(getTranslation('error_invalid'))}</span></div>
                </div>
            `;
        } else if (evalResult.valid) {
            const regtermStr = evalResult.regterm.toFixed(1);
            const admittedBadge = evalResult.isAdmitted
                ? `<span class="metric-pill pill-admitted">✓ ${getTranslation('tracker_status_admitted')} (${regtermStr})</span>`
                : `<span class="metric-pill pill-blocked">✕ ${getTranslation('tracker_status_blocked')}: ${evalResult.blockedReason}</span>`;

            let target70HTML = '';
            if (!evalResult.isAdmitted) {
                target70HTML = `<span class="metric-target-70 target-impossible">70+: <strong>✕</strong></span>`;
            } else if (evalResult.hasFinal) {
                const totalStr = evalResult.total.toFixed(1);
                const passedExam = evalResult.final >= 50;
                const is70 = passedExam && evalResult.total >= 70;
                const icon = is70 ? '✓' : '✕';
                const statusCls = is70 ? 'target-easy' : (passedExam ? 'target-hard' : 'target-impossible');
                target70HTML = `<span class="metric-target-70 ${statusCls}">${escapeHTML(getTranslation('tracker_final_score'))}: <strong>${totalStr} / 100</strong> ${icon}${!passedExam ? ' (FX)' : ''}</span>`;
            } else {
                const need70 = evalResult.need70;
                const styleClass = need70 > 100 ? 'target-impossible' : need70 <= 60 ? 'target-easy' : need70 <= 80 ? '' : 'target-hard';
                const displayVal = need70 > 100 ? '>100' : `${need70}`;
                target70HTML = `<span class="metric-target-70 ${styleClass}">${getTranslation('tracker_need_for_70')}: <strong>${displayVal}</strong></span>`;
            }

            let target90HTML = '';
            if (!evalResult.isAdmitted || evalResult.hasFinal) {
                target90HTML = '';
            } else {
                const need90 = evalResult.need90;
                const displayVal90 = need90 > 100 ? '>100' : `${need90}`;
                target90HTML = `<span class="metric-target-70">${getTranslation('tracker_need_for_90')}: <strong>${displayVal90}</strong></span>`;
            }

            footerHTML = `
                <div class="subject-metrics-footer">
                    <div>${admittedBadge}</div>
                    <div class="subject-targets">
                        ${target70HTML}
                        ${target90HTML}
                    </div>
                </div>
            `;
        }

        return footerHTML;
    }

    function renderForecast() {
        const odds = calculateOverallScholarshipOdds(subjectsState);
        const total = subjectsState.length;
        const hasForecast = total > 0 && odds.subjectsCount === total;
        const verdict = odds.verdictKey === 'tracker_verdict_lost' && odds.results.every(course => course.prob70 > 0)
            ? 'tracker_verdict_warning'
            : odds.verdictKey;

        // Update Dashboard Summary
        const coverage = document.getElementById('trackerCoverage');
        const verdictBox = document.getElementById('verdictBox');
        const bottleneckBox = document.getElementById('bottleneckBox');

        if (coverage) {
            const text = getTranslation('tracker_coverage', { ready: odds.subjectsCount, total });
            if (coverage.textContent !== text) coverage.textContent = text;
        }

        for (const [threshold, percent] of [[70, odds.prob70Percent], [90, odds.prob90Percent]]) {
            const fill = document.getElementById(`gauge${threshold}Fill`);
            const value = document.getElementById(`gauge${threshold}Value`);
            const belowOnePercent = percent === 0 && odds.results.every(course => course[`prob${threshold}`] > 0);
            if (fill) fill.style.width = hasForecast ? `${percent}%` : '0%';
            if (value) {
                value.textContent = hasForecast ? (belowOnePercent ? '<1%' : `${percent}%`) : '—';
                value.classList.toggle('is-pending', !hasForecast);
            }
        }

        if (verdictBox) {
            const stateByVerdict = {
                tracker_verdict_high: 'verdict-success',
                tracker_verdict_good: 'verdict-success',
                tracker_verdict_warning: 'verdict-warning',
                tracker_verdict_lost: 'verdict-danger'
            };
            const text = getTranslation(hasForecast ? verdict : 'tracker_enter_grades');
            if (verdictBox.textContent !== text) verdictBox.textContent = text;
            verdictBox.className = hasForecast ? `verdict-box ${stateByVerdict[verdict]}` : 'verdict-box';
        }

        if (bottleneckBox) {
            if (hasForecast && odds.bottleneck?.valid) {
                const course = odds.bottleneck;
                const name = course.name || getTranslation('subject');
                let summary;
                if (!course.isAdmitted) {
                    summary = getTranslation('tracker_bottleneck_blocked', { name, reason: course.blockedReason });
                } else if (course.need70 > 100) {
                    summary = getTranslation('tracker_bottleneck_unreachable', { name });
                } else {
                    summary = getTranslation('tracker_bottleneck_needed', { name, score: course.need70, odds: Math.round(course.prob70 * 100) });
                }
                bottleneckBox.textContent = summary;
                bottleneckBox.style.display = 'flex';
            } else {
                bottleneckBox.style.display = 'none';
            }
        }

        return odds.results;
    }

    function render() {
        const listContainer = document.getElementById('subjectsList');
        if (!listContainer) return;

        listContainer.innerHTML = '';

        if (subjectsState.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'empty-state';
            empty.textContent = getTranslation('tracker_empty_list');
            listContainer.appendChild(empty);
        }

        const results = renderForecast();

        // Render Cards
        subjectsState.forEach((sub, index) => {
            const evalResult = results[index] || evaluateSubject(sub);
            const card = document.createElement('div');
            card.className = 'subject-card';

            const rmBad = parseScoreField(sub.regmid).invalid;
            const reBad = parseScoreField(sub.regend).invalid;
            const fnBad = parseScoreField(sub.final).invalid;

            card.innerHTML = `
                <div class="subject-card-header">
                    <input type="text" class="subject-name-input" value="${escapeHTML(sub.name)}" placeholder="${getTranslation('tracker_subject_name')}" aria-label="${getTranslation('tracker_subject_name')}">
                    <button type="button" class="btn-remove-subject" title="${getTranslation('remove_item')}" aria-label="${getTranslation('remove_item')}">&times;</button>
                </div>
                <div class="subject-inputs-grid">
                    <div class="field-group">
                        <label for="tracker-regmid-${index}">${getTranslation('tracker_regmid')}</label>
                        <input type="number" min="0" max="100" id="tracker-regmid-${index}" class="field-input input-regmid" placeholder="0–100" aria-invalid="${rmBad}" value="${escapeHTML(sub.regmid !== '' ? sub.regmid : '')}">
                    </div>
                    <div class="field-group">
                        <label for="tracker-regend-${index}">${getTranslation('tracker_regend')}</label>
                        <input type="number" min="0" max="100" id="tracker-regend-${index}" class="field-input input-regend" placeholder="0–100" aria-invalid="${reBad}" value="${escapeHTML(sub.regend !== '' ? sub.regend : '')}">
                    </div>
                    <div class="field-group">
                        <label for="tracker-final-${index}">${getTranslation('tracker_final_optional')}</label>
                        <input type="number" min="0" max="100" id="tracker-final-${index}" class="field-input input-final" placeholder="0–100" aria-invalid="${fnBad}" value="${escapeHTML(sub.final !== '' ? sub.final : '')}">
                    </div>
                </div>
                <div class="subject-metrics">${renderMetrics(evalResult)}</div>
            `;

            // Event bindings
            const nameInput = card.querySelector('.subject-name-input');
            const rmInput = card.querySelector('.input-regmid');
            const reInput = card.querySelector('.input-regend');
            const finalInput = card.querySelector('.input-final');
            const removeBtn = card.querySelector('.btn-remove-subject');

            nameInput.addEventListener('input', (e) => {
                sub.name = e.target.value;
                saveState();
            });

            const handleScoreInput = () => {
                sub.regmid = rmInput.value.trim();
                sub.regend = reInput.value.trim();
                sub.final = finalInput.value.trim();
                saveState();
                for (const input of [rmInput, reInput, finalInput]) {
                    input.setAttribute('aria-invalid', String(parseScoreField(input.value).invalid));
                }
                const result = renderForecast()[index] || evaluateSubject(sub);
                card.querySelector('.subject-metrics').innerHTML = renderMetrics(result);
                scheduleTrackerCalculationTelemetry();
            };

            rmInput.addEventListener('input', handleScoreInput);
            reInput.addEventListener('input', handleScoreInput);
            finalInput.addEventListener('input', handleScoreInput);

            removeBtn.addEventListener('click', () => {
                removeSubject(sub.id);
            });

            listContainer.appendChild(card);
        });
    }

    document.addEventListener('DOMContentLoaded', () => {
        loadState();
        render();

        const compact = document.getElementById('trackerCompact');
        const list = document.getElementById('subjectsList');
        const setCompact = enabled => {
            list.classList.toggle('is-compact', enabled);
            compact.setAttribute('aria-pressed', String(enabled));
        };
        if (compact && list) {
            setCompact(readPreference('trackerCompact') === 'true');
            compact.addEventListener('click', () => {
                const enabled = compact.getAttribute('aria-pressed') !== 'true';
                setCompact(enabled);
                savePreference('trackerCompact', String(enabled));
            });
        }

        document.getElementById('btnAddSubject')?.addEventListener('click', () => addSubject());
        document.getElementById('btnDefaultSubjects')?.addEventListener('click', () => {
            populateDefaultSubjects(true);
            render();
        });
        document.getElementById('btnClearAll')?.addEventListener('click', clearAll);
        document.getElementById('btnShareTracker')?.addEventListener('click', shareTracker);

        // Import Modal Wiring
        const importModal = document.getElementById('importModal');
        const importTextarea = document.getElementById('importTextarea');
        const openImportBtn = document.getElementById('btnOpenImport');
        const closeImportBtn = document.getElementById('btnCloseImport');
        const cancelImportBtn = document.getElementById('btnCancelImport');
        const submitImportBtn = document.getElementById('btnSubmitImport');

        openImportBtn?.addEventListener('click', () => {
            if (importModal) {
                importModal.classList.add('show');
                if (importTextarea) {
                    importTextarea.value = '';
                    importTextarea.focus();
                }
            }
        });

        const closeImport = () => {
            importModal?.classList.remove('show');
            openImportBtn?.focus();
        };

        closeImportBtn?.addEventListener('click', closeImport);
        cancelImportBtn?.addEventListener('click', closeImport);
        importModal?.addEventListener('click', (e) => {
            if (e.target === importModal) closeImport();
        });

        submitImportBtn?.addEventListener('click', () => {
            const raw = importTextarea ? importTextarea.value : '';
            const parsed = parseLmsGradeText(raw);
            if (parsed.length > 0) {
                const isOnlyEmpty = subjectsState.every(s => s.regmid === '' && s.regend === '');
                if (isOnlyEmpty) {
                    subjectsState = parsed;
                } else {
                    subjectsState.push(...parsed);
                }
                saveState();
                render();
                closeImport();
                showToast(getTranslation('tracker_import_success', { count: parsed.length }));
                clearTimeout(trackerTelemetryTimer);
                if (typeof window.trackCalculation === 'function') {
                    window.trackCalculation('tracker');
                }
            } else {
                alert('Не удалось распознать данные. Убедитесь, что в тексте есть строки Register Midterm / Register Endterm');
            }
        });
    });

    // Re-render when language toggle triggers applyTranslations
    window.addEventListener('languageChanged', render);
}

// Node.js commonjs export for tests
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        estimateFinalProbability,
        evaluateSubject,
        calculateOverallScholarshipOdds,
        parseLmsGradeText
    };
}
