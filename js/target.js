// js/target.js
// Reverse Cumulative GPA calculator (Target GPA)
(function () {
    'use strict';

    const FORECAST_LEVELS = [2.00, 2.33, 2.67, 3.00, 3.33, 3.67, 4.00];
    const lastSpiceIdx = new Map();
    function pickSpiceKey(baseKey) {
        const keys = [baseKey, `${baseKey}_2`, `${baseKey}_3`];
        const prev = lastSpiceIdx.get(baseKey);
        let idx = Math.floor(Math.random() * keys.length);
        if (idx === prev) idx = (idx + 1) % keys.length;
        lastSpiceIdx.set(baseKey, idx);
        return keys[idx];
    }
    const GPA_STEPS = [
        { g: 4.00, l: 'A' },
        { g: 3.67, l: 'A−' },
        { g: 3.33, l: 'B+' },
        { g: 3.00, l: 'B' },
        { g: 2.67, l: 'B−' },
        { g: 2.33, l: 'C+' },
        { g: 2.00, l: 'C' },
        { g: 1.67, l: 'C−' },
        { g: 1.33, l: 'D+' },
        { g: 1.00, l: 'D' },
        { g: 0.00, l: 'F' }
    ];

    function gpaToLetterRange(gpa) {
        if (gpa >= 3.98) return 'A';
        if (gpa <= 0.02) return 'F';
        for (let i = 0; i < GPA_STEPS.length; i++) {
            if (Math.abs(gpa - GPA_STEPS[i].g) <= 0.02) {
                return GPA_STEPS[i].l;
            }
        }
        for (let i = 0; i < GPA_STEPS.length - 1; i++) {
            const high = GPA_STEPS[i];
            const low = GPA_STEPS[i + 1];
            if (gpa < high.g && gpa > low.g) {
                return `${low.l} / ${high.l}`;
            }
        }
        return 'F';
    }

    function computeTargetGPA(currentGpa, currentCredits, futureCredits, targetGpa) {
        if (!Number.isFinite(currentGpa) || currentGpa < 0 || currentGpa > 4) return null;
        if (!Number.isFinite(targetGpa) || targetGpa < 0 || targetGpa > 4) return null;
        if (!Number.isFinite(currentCredits) || currentCredits < 0 || currentCredits > 500) return null;
        if (!Number.isFinite(futureCredits) || futureCredits <= 0 || futureCredits > 500) return null;

        const totalCredits = currentCredits + futureCredits;
        const requiredGpa = (targetGpa * totalCredits - currentGpa * currentCredits) / futureCredits;
        const maxPossibleGpa = (currentGpa * currentCredits + 4.0 * futureCredits) / totalCredits;

        let status = 'achievable';
        if (requiredGpa > 4.000001) {
            status = 'impossible';
        } else if (requiredGpa <= 0) {
            status = 'already_reached';
        }

        const forecast = FORECAST_LEVELS.map((futureGpa) => {
            const finalGpa = (currentGpa * currentCredits + futureGpa * futureCredits) / totalCredits;
            return {
                futureGpa,
                finalGpa,
                reachesTarget: finalGpa + 1e-9 >= targetGpa,
                isTargetRow: false
            };
        });

        if (status === 'achievable') {
            const existing = forecast.find((row) => Math.abs(row.futureGpa - requiredGpa) < 0.005);
            if (existing) {
                existing.isTargetRow = true;
                existing.reachesTarget = true;
            } else {
                forecast.push({
                    futureGpa: requiredGpa,
                    finalGpa: targetGpa,
                    reachesTarget: true,
                    isTargetRow: true
                });
                forecast.sort((a, b) => a.futureGpa - b.futureGpa);
            }
        }

        return {
            currentGpa,
            currentCredits,
            futureCredits,
            totalCredits,
            targetGpa,
            requiredGpa,
            maxPossibleGpa,
            nearestLetter: status === 'achievable' ? gpaToLetterRange(requiredGpa) : null,
            status,
            forecast
        };
    }

    function parseField(id) {
        const el = document.getElementById(id);
        if (!el) return NaN;
        const raw = String(el.value ?? '').trim();
        if (raw === '') return NaN;
        return Number(raw.replace(',', '.'));
    }

    function renderResult(track = true) {
        const resultDiv = document.getElementById('result');
        if (!resultDiv) return;

        const currentGpa = parseField('currentGpa');
        const currentCredits = parseField('currentCredits');
        const futureCredits = parseField('futureCredits');
        const targetGpa = parseField('targetGpa');

        const data = computeTargetGPA(currentGpa, currentCredits, futureCredits, targetGpa);
        if (!data) {
            resultDiv.className = 'result danger show';
            resultDiv.innerHTML = `<h2>${translationHTML('att_error')}</h2><p>${translationHTML('target_invalid')}</p>`;
            return;
        }

        let boxClass = 'success';
        let headerHTML = '';
        let summaryHTML = '';
        let spiceKey = 'target_spice_medium';

        if (data.status === 'impossible') {
            boxClass = 'danger';
            spiceKey = 'target_spice_impossible';
            headerHTML = `<h2>${translationHTML('target_impossible_title')}</h2>`;
            summaryHTML = `<p>${translationHTML('target_impossible_desc', {
                required: data.requiredGpa.toFixed(2),
                max: data.maxPossibleGpa.toFixed(3)
            })}</p>`;
        } else if (data.status === 'already_reached') {
            boxClass = 'success';
            spiceKey = 'target_spice_reached';
            headerHTML = `<h2>${translationHTML('target_reached_title')}</h2>`;
            summaryHTML = `<p>${translationHTML('target_reached_desc', {
                target: data.targetGpa.toFixed(2)
            })}</p>`;
        } else {
            boxClass = data.requiredGpa > 3.50 ? 'warning' : 'success';
            if (data.requiredGpa > 3.85) spiceKey = 'target_spice_extreme';
            else if (data.requiredGpa > 3.50) spiceKey = 'target_spice_hard';
            else if (data.requiredGpa > 2.70) spiceKey = 'target_spice_medium';
            else spiceKey = 'target_spice_easy';
            headerHTML = `<h2>${translationHTML('target_result_title')}</h2>`;
            summaryHTML = `
                <div class="target-hero-row">
                    <span class="target-hero-score">${data.requiredGpa.toFixed(2)} / 4.00</span>
                    <span class="target-letter-badge">${data.nearestLetter}</span>
                </div>
                <p>${translationHTML('target_achievable_desc', {
                    required: data.requiredGpa.toFixed(2),
                    credits: String(data.futureCredits),
                    target: data.targetGpa.toFixed(2)
                })}</p>
            `;
        }
        const targetTier = spiceKey.replace('target_spice_', '');
        if (typeof getModeCommentHTML === 'function') {
            summaryHTML += getModeCommentHTML(`target_${targetTier}`, {
                standard: [`target_std_${targetTier}_1`, `target_std_${targetTier}_2`],
                serious: [`target_ser_${targetTier}_1`, `target_ser_${targetTier}_2`],
                evil: [spiceKey, `${spiceKey}_2`, `${spiceKey}_3`]
            }, 'target-spice');
        }

        const forecastRows = data.forecast.map((row) => {
            const rowClass = row.isTargetRow ? ' class="target-row-highlight"' : '';
            const mark = row.reachesTarget ? '<span aria-hidden="true">✓</span>' : '';
            return `<tr${rowClass}><td>${row.futureGpa.toFixed(2)}</td><td><strong>${row.finalGpa.toFixed(3)}</strong><span class="target-forecast-mark">${mark}</span></td></tr>`;
        }).join('');

        resultDiv.className = `result ${boxClass} show`;
        resultDiv.innerHTML = `
            ${headerHTML}
            ${summaryHTML}
            <div class="calculation">
                <h3 id="target-forecast-heading">${translationHTML('target_forecast_title')}</h3>
                <div tabindex="0" role="region" aria-labelledby="target-forecast-heading" class="target-table-wrapper">
                    <table class="target-forecast-table">
                        <thead>
                            <tr>
                                <th scope="col">${translationHTML('target_forecast_col_future')}</th>
                                <th scope="col">${translationHTML('target_forecast_col_final')}</th>
                            </tr>
                        </thead>
                        <tbody>${forecastRows}</tbody>
                    </table>
                </div>
            </div>
            <div class="info">${translationHTML('target_model_note')}</div>
        `;

        if (track && typeof window.trackCalculation === 'function') {
            window.trackCalculation('target');
        }
    }

    function syncFieldAria(el) {
        if (!el || typeof el.checkValidity !== 'function') return;
        const raw = String(el.value ?? '').trim();
        const invalid = raw !== '' && !el.checkValidity();
        el.setAttribute('aria-invalid', invalid ? 'true' : 'false');
    }

    function initTargetGPA() {
        const btn = document.getElementById('calculate-target');
        if (btn) btn.addEventListener('click', () => renderResult(true));

        document.querySelectorAll('input').forEach((input) => {
            input.addEventListener('keypress', (e) => {
                if (e.key === 'Enter') renderResult(true);
            });
            input.addEventListener('blur', () => syncFieldAria(input));
            input.addEventListener('input', () => {
                if (input.getAttribute('aria-invalid') === 'true') syncFieldAria(input);
            });
        });

        document.querySelectorAll('[data-target-preset]').forEach((chip) => {
            chip.addEventListener('click', () => {
                const targetEl = document.getElementById('targetGpa');
                if (!targetEl) return;
                targetEl.value = chip.dataset.targetPreset;
                syncFieldAria(targetEl);
                const hasOtherFields = ['currentGpa', 'currentCredits', 'futureCredits'].every(
                    (id) => String(document.getElementById(id)?.value ?? '').trim() !== ''
                );
                if (hasOtherFields) renderResult(true);
            });
        });

        window.addEventListener('languageChanged', () => {
            const resultDiv = document.getElementById('result');
            if (resultDiv && resultDiv.classList.contains('show')) {
                renderResult(false);
            }
        });
        window.addEventListener('modeChanged', () => {
            const resultDiv = document.getElementById('result');
            if (resultDiv && resultDiv.classList.contains('show')) {
                renderResult(false);
            }
        });
    }

    window.computeTargetGPA = computeTargetGPA;

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initTargetGPA, { once: true });
    } else {
        initTargetGPA();
    }
})();

