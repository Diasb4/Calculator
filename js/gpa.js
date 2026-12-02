// Функция для определения GPA по проценту
//P.S Привет всем тем кто лазит в моем коде :)
function percentageToGPA(percentage) {
    if (percentage >= 95) return 4.0;
    if (percentage >= 90) return 3.67;
    if (percentage >= 85) return 3.33;
    if (percentage >= 80) return 3.0;
    if (percentage >= 75) return 2.67;
    if (percentage >= 70) return 2.33;
    if (percentage >= 65) return 2.0;
    if (percentage >= 60) return 1.67;
    if (percentage >= 55) return 1.33;
    if (percentage >= 50) return 1.0;
    return 0.0;
}

const LETTER_GPA_MAP = {
    'A': 4.00, 'A-': 3.67,
    'B+': 3.33, 'B': 3.00, 'B-': 2.67,
    'C+': 2.33, 'C': 2.00, 'C-': 1.67,
    'D+': 1.33, 'D': 1.00,
    'FX': 0.00, 'F': 0.00
};

function parseGradeInput(raw) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) return null;
    const upper = trimmed.toUpperCase();
    if (Object.prototype.hasOwnProperty.call(LETTER_GPA_MAP, upper)) {
        return { display: upper, gpa: LETTER_GPA_MAP[upper] };
    }
    const num = Number(trimmed.replace(',', '.'));
    if (Number.isFinite(num) && num >= 0 && num <= 100) {
        return { display: `${num}%`, gpa: percentageToGPA(num) };
    }
    return null;
}

// Генерация формы для предметов
document.getElementById('generate-subjects').addEventListener('click', function () {
    const subjectsCount = Number(document.getElementById('subjects-count').value);
    const container = document.getElementById('subjects-container');

    if (!Number.isInteger(subjectsCount) || subjectsCount < 1 || subjectsCount > 20) {
        showResult(translationHTML('gpa_correct_count'), 'error');
        return;
    }

    // Очищаем контейнер
    container.innerHTML = '';
    document.getElementById('result').classList.remove('show');

    // Создаем поля для каждого предмета
    for (let i = 0; i < subjectsCount; i++) {
        const subjectDiv = document.createElement('div');
        subjectDiv.className = 'subject-input';
        subjectDiv.innerHTML = `
                    <input type="text" class="subject-name" placeholder="${getTranslation('subject_name', {number: i + 1})}" data-translate="subject_name" data-translate-type="placeholder" data-translate-params='{"number":${i + 1}}' >
                    <input type="number" class="subject-credits" placeholder="${getTranslation('cumulative_credits')}" data-translate="cumulative_credits" data-translate-type="placeholder" min="0" step="0.5" value="">
                    <input type="text" class="subject-grade" placeholder="${getTranslation('grade_percentage')}" data-translate="grade_percentage" data-translate-type="placeholder" value="">
                    <button class="remove-subject" data-translate="remove_item" data-translate-type="aria-label">×</button>
                `;
        container.appendChild(subjectDiv);

        // Добавляем обработчик для кнопки удаления
        subjectDiv.querySelector('.remove-subject').addEventListener('click', function () {
            container.removeChild(subjectDiv);
            document.getElementById('result').classList.remove('show');
        });
    }

    // Показываем кнопку расчета
    document.getElementById('calculate-gpa').style.display = 'block';
    applyTranslations();
});

// Функция для отображения результата
function showResult(message, type) {
    const resultDiv = document.getElementById('result');
    resultDiv.className = `result ${type} show`;
    resultDiv.innerHTML = `<p>${message}</p>`;
}

// Расчет GPA
document.getElementById('calculate-gpa').addEventListener('click', function () {
    const subjectInputs = document.querySelectorAll('.subject-input');
    let totalWeightedGPA = 0;
    let totalCredits = 0;
    let hasErrors = false;

    // Создаем таблицу для результатов
    let resultsHTML = `
                <h2>${translationHTML('cumulative_results')}</h2>
                <div class="subjects-table-wrapper">
                    <table class="subjects-table">
                        <thead>
                            <tr>
                                <th>${translationHTML('subject')}</th>
                                <th>${translationHTML('cumulative_credits')}</th>
                                <th>${translationHTML('grade_percentage')}</th>
                                <th>GPA</th>
                                <th>${translationHTML('cumulative_weighted')}</th>
                            </tr>
                        </thead>
                        <tbody>
            `;

    // Проверяем каждую строку и рассчитываем GPA
    subjectInputs.forEach((input, index) => {
        const name = input.querySelector('.subject-name').value;
        const credits = parseFloat(input.querySelector('.subject-credits').value);
        const parsedGrade = parseGradeInput(input.querySelector('.subject-grade').value);

        // Проверяем валидность данных
        if (!Number.isFinite(credits) || credits <= 0) {
            input.querySelector('.subject-credits').style.borderColor = '#dc3545';
            hasErrors = true;
        } else {
            input.querySelector('.subject-credits').style.borderColor = '';
        }

        if (!parsedGrade) {
            input.querySelector('.subject-grade').style.borderColor = '#dc3545';
            hasErrors = true;
        } else {
            input.querySelector('.subject-grade').style.borderColor = '';
        }

        // Если данные валидны, добавляем к расчетам
        if (Number.isFinite(credits) && credits > 0 && parsedGrade) {
            const gpa = parsedGrade.gpa;
            const weightedGPA = gpa * credits;
            totalWeightedGPA += weightedGPA;
            totalCredits += credits;

            // Добавляем строку в таблицу результатов
            resultsHTML += `
                        <tr>
                            <td>${name ? escapeHTML(name) : translationHTML('subject') + ' ' + (index + 1)}</td>
                            <td>${credits}</td>
                            <td>${parsedGrade.display}</td>
                            <td>${gpa.toFixed(2)}</td>
                            <td>${weightedGPA.toFixed(2)}</td>
                        </tr>
                    `;
        }
    });

    resultsHTML += `</tbody></table></div>`;

    if (hasErrors) {
        showResult(translationHTML('gpa_fill_all'), 'error');
        return;
    }

    if (totalCredits === 0) {
        showResult(translationHTML('gpa_insufficient'), 'error');
        return;
    }

    const overallGPA = totalWeightedGPA / totalCredits;
    const gpaTier = overallGPA >= 3.67 ? 'high' : overallGPA >= 3.00 ? 'good' : overallGPA >= 2.00 ? 'pass' : 'low';
    const gpaSpiceHTML = (typeof getModeCommentHTML === 'function')
        ? getModeCommentHTML(`gpa_${gpaTier}`, {
            standard: [`gpa_std_${gpaTier}_1`, `gpa_std_${gpaTier}_2`],
            serious: [`gpa_ser_${gpaTier}_1`, `gpa_ser_${gpaTier}_2`],
            evil: [`gpa_spice_${gpaTier}_1`, `gpa_spice_${gpaTier}_2`, `gpa_spice_${gpaTier}_3`]
        }, 'gpa-spice')
        : '';

    // Добавляем общий GPA к результатам
    resultsHTML += `
                <div class="total-gpa">
                    <h3>${translationHTML('gpa_overall')}</h3>
                    <div class="gpa-value">${overallGPA.toFixed(2)}</div>
                    ${gpaSpiceHTML}
                    <p>${translationHTML('sigma_gpa_credits')} = ${totalWeightedGPA.toFixed(2)}</p>
                    <p>${translationHTML('sigma_credits')} = ${totalCredits}</p>
                    <p>${totalWeightedGPA.toFixed(2)} / ${totalCredits} = ${overallGPA.toFixed(2)}</p>
                </div>
            `;

    const resultDiv = document.getElementById('result');
    resultDiv.className = 'result success show';
    resultDiv.innerHTML = resultsHTML;
    if (typeof window.trackCalculation === 'function') {
        window.trackCalculation('gpa');
    }
});

window.addEventListener('modeChanged', () => {
    const resultDiv = document.getElementById('result');
    if (resultDiv && resultDiv.classList.contains('show')) {
        document.getElementById('calculate-gpa')?.click();
    }
});

// Обработчик нажатия Enter в полях ввода
document.addEventListener('keypress', function (e) {
    if (e.key === 'Enter') {
        if (e.target && e.target.id === 'subjects-count') {
            document.getElementById('generate-subjects')?.click();
        } else {
            document.getElementById('calculate-gpa')?.click();
        }
    }
});

// Автоматическая генерация формы при загрузке
document.addEventListener('DOMContentLoaded', function () {
    document.getElementById('generate-subjects').click();
});
