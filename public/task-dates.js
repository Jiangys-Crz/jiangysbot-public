export function repeatLabel(rule = {}) {
  if (rule.kind === 'dates') return (rule.dates || []).join('、')
  if (rule.kind === 'monthly') return '每月' + (rule.daysOfMonth || [rule.dayOfMonth]).map(day => day + '日').join('、')
  if (rule.kind === 'workdays') return '工作日（周一至周五）'
  if (rule.weekdays?.length && rule.weekdays.length < 7) return rule.weekdays.map(day => '周' + '一二三四五六日'[day-1]).join('、')
  return '每天'
}

class TaskDates extends HTMLElement {
  get values() { return [...this.querySelectorAll('[data-date]')].map(button => button.dataset.date) }
  set values(dates) {
    this.connectedCallback()
    const selected = this.querySelector('.task-dates-selected')
    selected.replaceChildren()
    for (const date of [...new Set(dates || [])].sort()) {
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.className = 'ghost'
      remove.dataset.date = date
      remove.textContent = date + ' ×'
      remove.setAttribute('aria-label','移除 ' + date)
      remove.onclick = () => remove.remove()
      selected.append(remove)
    }
    this.querySelector('input').value = ''
  }
  connectedCallback() {
    if (this.firstElementChild) return
    this.innerHTML = '<label>选择执行日期<input type="date"></label><button type="button" class="ghost">添加日期</button><div class="task-dates-selected" aria-live="polite"></div>'
    const picker = this.querySelector('input')
    this.querySelector('button').onclick = () => {
      if (picker.value && picker.reportValidity()) this.values = [...this.values,picker.value]
    }
  }
}
customElements.define('task-dates',TaskDates)
