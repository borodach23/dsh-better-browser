/**
 * The question browser_request_user_action puts in the DSH chat. DSH shows it in place of the chat
 * input, and a notification plugin of DSH can tell the user about it while DSH is in the background
 * or hidden in the tray. The banner above the tab stays the other way to answer.
 */
import { truncate } from './policy.js'

const COPY = {
  en: {
    header: 'Browser',
    detail: 'Do it in the browser tab of this chat, in the right sidebar; the same buttons are above the tab.',
    done: 'Done',
    doneHint: 'I did this step in the browser tab',
    cancel: 'Cancel',
    cancelHint: 'I will not do it; the agent asks how to go on',
  },
  ru: {
    header: 'Браузер',
    detail: 'Сделайте это во вкладке браузера этого чата, в правой панели; такие же кнопки есть над вкладкой.',
    done: 'Готово',
    doneHint: 'Я сделал этот шаг во вкладке браузера',
    cancel: 'Отмена',
    cancelHint: 'Не буду; агент спросит, как быть дальше',
  },
}

/** @returns {'en'|'ru'} */
export function questionLocale(value) {
  return value === 'ru' ? 'ru' : 'en'
}

/**
 * Ask the user in the DSH chat to do one step and say when it is done.
 * @param {any} service - DSH's userQuestions service, or undefined.
 * @param {any} exec - tool execution context; DSH asks only for the exact live agent of the chat.
 * @param {string} message - what the user should do.
 * @param {'en'|'ru'} locale - language of the window that shows the tab.
 * @param {AbortSignal} signal - withdraws the question.
 * @returns {Promise<{outcome: 'done'|'cancelled'|'replied'|'skipped', note?: string} | undefined>}
 *   undefined when DSH cannot ask here (no answer UI, a subagent, an older DSH) or the user closed
 *   the question without answering it.
 */
export async function askStep(service, exec, message, locale, signal) {
  if (typeof service?.ask !== 'function' || exec?.agent === undefined) return undefined
  const copy = COPY[questionLocale(locale)]
  let answer
  try {
    answer = await service.ask({
      questions: [{
        id: 'step',
        header: copy.header,
        question: truncate(message, 500),
        detail: copy.detail,
        options: [{ label: copy.done, description: copy.doneHint }, { label: copy.cancel, description: copy.cancelHint }],
      }],
      agent: exec.agent,
      signal,
    })
  } catch {
    return undefined
  }
  const item = Array.isArray(answer?.answers) ? answer.answers.find(entry => entry?.id === 'step') : undefined
  const selected = Array.isArray(item?.selected) ? item.selected : []
  const note = typeof item?.custom === 'string' ? truncate(item.custom.trim(), 1000) : ''
  const outcome = selected.includes(copy.done) ? 'done' : selected.includes(copy.cancel) ? 'cancelled' : note !== '' ? 'replied' : 'skipped'
  return { outcome, ...(note === '' ? {} : { note }) }
}
