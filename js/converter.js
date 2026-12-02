// js/converter.js
// Grade converter (% <-> Letter <-> ECTS <-> 4.00 GPA) matching AITU scale in api/bot/index.js
(function () {
    'use strict';

    const GRADE_SCALE = [
        { min: 95, max: 100, letter: 'A', ects: 'A', gpa: 4.00, status: 'success' },
        { min: 90, max: 94.99, letter: 'A-', ects: 'B', gpa: 3.67, status: 'success' },
        { min: 85, max: 89.99, letter: 'B+', ects: 'C', gpa: 3.33, status: 'success' },
        { min: 80, max: 84.99, letter: 'B', ects: 'C', gpa: 3.00, status: 'success' },
        { min: 75, max: 79.99, letter: 'B-', ects: 'D', gpa: 2.67, status: 'warning' },
        { min: 70, max: 74.99, letter: 'C+', ects: 'D', gpa: 2.33, status: 'warning' },
        { min: 65, max: 69.99, letter: 'C', ects: 'E', gpa: 2.00, status: 'warning' },
        { min: 60, max: 64.99, letter: 'C-', ects: 'E', gpa: 1.67, status: 'warning' },
        { min: 55, max: 59.99, letter: 'D+', ects: 'E', gpa: 1.33, status: 'warning' },
        { min: 50, max: 54.99, letter: 'D', ects: 'E', gpa: 1.00, status: 'warning' },
        { min: 25, max: 49.99, letter: 'FX', ects: 'FX', gpa: 0.00, status: 'danger' },
        { min: 0, max: 49.99, letter: 'F', ects: 'F', gpa: 0.00, status: 'danger' }
    ];

    function convertValue(rawInput) {
        const trimmed = String(rawInput ?? '').trim();
        if (!trimmed) return null;

        const upper = trimmed.toUpperCase();
        const byLetter = GRADE_SCALE.find(row => row.letter === upper);
        if (byLetter) {
            return {
                mode: 'letter',
                input: upper,
                letter: byLetter.letter,
                ects: byLetter.ects,
                gpa: byLetter.gpa,
                range: byLetter.letter === 'FX' ? '25–49%' : byLetter.letter === 'F' ? '0–49%' : `${byLetter.min}–${Math.floor(byLetter.max)}%`,
                status: byLetter.status
            };
        }

        const num = Number(trimmed.replace('%', '').replace(',', '.'));
        if (!Number.isFinite(num) || num < 0 || num > 100) return null;

        const byPercent = GRADE_SCALE.find(row => row.letter !== 'FX' && num >= row.min);
        const match = byPercent || GRADE_SCALE[GRADE_SCALE.length - 1];
        return {
            mode: 'percent',
            input: `${num}%`,
            letter: match.letter,
            ects: match.ects,
            gpa: match.gpa,
            range: match.letter === 'F' ? '0–49%' : `${match.min}–${Math.floor(match.max)}%`,
            status: match.status
        };
    }

    function renderConversion(track = true) {
        const inputEl = document.getElementById('gradeInput');
        const resultDiv = document.getElementById('result');
        if (!inputEl || !resultDiv) return;

        const res = convertValue(inputEl.value);
        if (!res) {
            resultDiv.className = 'result danger show';
            resultDiv.innerHTML = `<h2>${translationHTML('att_error')}</h2><p>${translationHTML('converter_invalid')}</p>`;
            return;
        }

        const convTier = res.gpa >= 3.67 ? 'top' : res.gpa >= 3.00 ? 'good' : res.gpa >= 2.33 ? 'mid' : res.gpa >= 1.00 ? 'low' : 'fail';
        const convSpiceHTML = (typeof getModeCommentHTML === 'function')
            ? getModeCommentHTML(`conv_${convTier}`, {
                standard: [`conv_std_${convTier}_1`, `conv_std_${convTier}_2`],
                serious: [`conv_ser_${convTier}_1`, `conv_ser_${convTier}_2`],
                evil: [`conv_spice_${convTier}_1`, `conv_spice_${convTier}_2`, `conv_spice_${convTier}_3`]
            }, 'conv-spice')
            : '';

        resultDiv.className = `result ${res.status} show`;
        resultDiv.innerHTML = `
            <h2>${translationHTML('converter_result_title')}</h2>
            <p class="highlight">${res.letter} · ${res.gpa.toFixed(2)} GPA</p>
            ${convSpiceHTML}
            <div class="calculation">
                <p><strong>${translationHTML('converter_letter_label')}:</strong> ${res.letter} (ECTS: ${res.ects})</p>
                <p><strong>GPA:</strong> ${res.gpa.toFixed(2)} / 4.00</p>
                <p><strong>${translationHTML('converter_range_label')}:</strong> ${res.range}</p>
            </div>
        `;

        if (track && typeof window.trackCalculation === 'function') {
            window.trackCalculation('convert');
        }
    }

    function initConverter() {
        const btn = document.getElementById('convert-grade');
        const input = document.getElementById('gradeInput');
        if (btn) btn.addEventListener('click', () => renderConversion(true));
        if (input) {
            input.addEventListener('keypress', (e) => {
                if (e.key === 'Enter') renderConversion(true);
            });
            input.addEventListener('blur', () => {
                const raw = String(input.value ?? '').trim();
                input.setAttribute('aria-invalid', raw !== '' && !convertValue(raw) ? 'true' : 'false');
            });
        }
        document.querySelectorAll('[data-convert-preset]').forEach((chip) => {
            chip.addEventListener('click', () => {
                if (!input) return;
                input.value = chip.dataset.convertPreset;
                input.setAttribute('aria-invalid', 'false');
                renderConversion(true);
            });
        });
        window.addEventListener('languageChanged', () => {
            const resultDiv = document.getElementById('result');
            if (resultDiv && resultDiv.classList.contains('show')) {
                renderConversion(false);
            }
        });
        window.addEventListener('modeChanged', () => {
            const resultDiv = document.getElementById('result');
            if (resultDiv && resultDiv.classList.contains('show')) {
                renderConversion(false);
            }
        });
    }

    window.convertGradeValue = convertValue;

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initConverter, { once: true });
    } else {
        initConverter();
    }
})();

