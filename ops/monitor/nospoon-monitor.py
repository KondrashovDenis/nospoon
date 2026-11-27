#!/usr/bin/env python3
"""NoSpoon relay monitor.

Запускается таймером раз в 5 минут. Читает /health у relay и пишет в Telegram
при смене состояния:

  * relay не отвечает (после двух неудач подряд — одиночный сбой сети не шумит);
  * хранилище (Pinata) не принимает файлы — relay работает в запасном режиме;
  * проверка хранилища давно не обновлялась — cron у relay не выполняется;
  * выросло число сообщений, принятых в запасном режиме.

Пока проблема держится, напоминает раз в сутки. О восстановлении тоже сообщает.
Секретов в скрипте нет: сообщения уходят через общий denciao-tg.sh.

  nospoon-monitor.py                 обычный запуск
  nospoon-monitor.py --test          отправить тестовое сообщение и выйти
  nospoon-monitor.py --dry-run       печатать сообщения вместо отправки
"""
import argparse
import json
import subprocess
import sys
import time
import urllib.error
import urllib.request

BASE = '/home/denciao/denciao-watchdog'
DEFAULT_URL = 'https://spoon-messenger-relay.nonospoon.workers.dev/health'
DEFAULT_STATE = BASE + '/state/nospoon-monitor.json'
DEFAULT_TG = BASE + '/bin/denciao-tg.sh'

DOWN_AFTER_FAILURES = 2          # сколько неудач подряд считать падением relay
PROBE_STALE_MINUTES = 100        # проба идёт дважды в час; 100 минут — три пропуска
REMINDER_SECONDS = 24 * 3600

REASONS = {
    'no_key': 'в relay не задан ключ Pinata',
    'pin_timeout': 'Pinata не отвечает (таймаут)',
    'pin_network': 'нет связи с Pinata',
    'pin_bad_response': 'Pinata вернула непонятный ответ',
    'pin_http_401': 'Pinata отклонила ключ (401)',
    'pin_http_403': 'Pinata запретила загрузку (403) — ключ, права или тип файла',
    'pin_http_429': 'превышен лимит запросов Pinata (429)',
}

WHAT = {
    'relay_down': 'relay',
    'storage_fail': 'хранилище Pinata',
    'probe_stale': 'проверка хранилища',
}


def fetch(url):
    """Вернуть (health, None) либо (None, причина). Одна повторная попытка."""
    error = 'нет ответа'
    for attempt in range(2):
        try:
            request = urllib.request.Request(url, headers={'User-Agent': 'nospoon-monitor/1.0'})
            with urllib.request.urlopen(request, timeout=15) as response:
                data = json.loads(response.read().decode('utf-8'))
            if data.get('relay') != 'ok':
                raise ValueError('неожиданный ответ')
            return data, None
        except urllib.error.HTTPError as exc:
            error = 'HTTP %s' % exc.code
        except (TimeoutError, OSError) as exc:  # URLError — потомок OSError
            error = 'таймаут' if 'timed out' in str(exc).lower() else 'нет соединения'
        except ValueError:
            error = 'ответ не разобрать'
        if attempt == 0:
            time.sleep(3)
    return None, error


def duration(seconds):
    seconds = int(max(0, seconds))
    if seconds < 3600:
        return '%d мин' % max(1, seconds // 60)
    if seconds < 86400:
        return '%d ч %d мин' % (seconds // 3600, seconds % 3600 // 60)
    return '%d д %d ч' % (seconds // 86400, seconds % 86400 // 3600)


def describe(problem, detail):
    if problem == 'relay_down':
        return ('🔴 NoSpoon: relay не отвечает (%s). '
                'Отправка и чтение сообщений не работают.' % detail)
    if problem == 'storage_fail':
        reason = REASONS.get(detail, detail or 'причина неизвестна')
        return ('🔴 NoSpoon: Pinata не принимает файлы — %s. '
                'Сообщения пока живут только в relay (запасной режим), '
                'отправка работает.' % reason)
    if problem == 'probe_stale':
        return ('🟠 NoSpoon: проверка хранилища не обновлялась %s — '
                'похоже, cron у relay не выполняется.' % detail)
    return '🟠 NoSpoon: %s %s' % (problem, detail)


def evaluate(health, error, state):
    """Определить текущую проблему: ('', '') — всё в порядке."""
    if health is None:
        state['down_streak'] = state.get('down_streak', 0) + 1
        if state['down_streak'] >= DOWN_AFTER_FAILURES:
            return 'relay_down', error
        # одиночный сбой: состояние не меняем
        return state.get('problem', ''), state.get('detail', '')

    state['down_streak'] = 0

    if health.get('storage') == 'fail':
        return 'storage_fail', health.get('detail', '')

    checked_at = health.get('checked_at') or 0
    if checked_at:
        age_minutes = (health.get('now', 0) - checked_at) / 60000
        if age_minutes > PROBE_STALE_MINUTES:
            return 'probe_stale', duration(age_minutes * 60)

    return '', ''


def main():
    parser = argparse.ArgumentParser(description='NoSpoon relay monitor')
    parser.add_argument('--url', default=DEFAULT_URL)
    parser.add_argument('--state', default=DEFAULT_STATE)
    parser.add_argument('--tg', default=DEFAULT_TG)
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--test', action='store_true')
    args = parser.parse_args()

    def notify(text):
        if args.dry_run:
            print('NOTIFY:', text)
            return
        subprocess.run(['/bin/bash', args.tg, text], timeout=30, check=False)

    if args.test:
        health, error = fetch(args.url)
        status = ('relay отвечает, хранилище: %s' % health.get('storage')) if health else ('relay не отвечает: %s' % error)
        notify('🧪 NoSpoon: тест оповещения мониторинга. Сейчас: %s.' % status)
        return 0

    try:
        with open(args.state, encoding='utf-8') as handle:
            state = json.load(handle)
    except (OSError, ValueError):
        state = {}

    now = time.time()
    health, error = fetch(args.url)
    previous = state.get('problem', '')
    problem, detail = evaluate(health, error, state)

    if problem != previous:
        if problem:
            notify(describe(problem, detail))
        else:
            notify('✅ NoSpoon: %s снова в порядке. Длилось %s.' % (
                WHAT.get(previous, previous), duration(now - state.get('since', now))))
        state['since'] = now
        state['last_notice'] = now
    elif problem and now - state.get('last_notice', 0) > REMINDER_SECONDS:
        notify('%s Держится уже %s.' % (describe(problem, detail), duration(now - state.get('since', now))))
        state['last_notice'] = now

    state['problem'] = problem
    state['detail'] = detail

    # Сообщения, ушедшие в запасной режим: сообщаем о приросте счётчика
    if health is not None:
        counter = int(health.get('relay_only') or 0)
        known = state.get('relay_only')
        if known is not None and counter > known:
            notify('⚠️ NoSpoon: %d сообщ. принято в запасном режиме (без IPFS), всего %d.' % (
                counter - known, counter))
        state['relay_only'] = counter

    state['checked'] = int(now)
    if not args.dry_run or args.state != DEFAULT_STATE:
        with open(args.state, 'w', encoding='utf-8') as handle:
            json.dump(state, handle, ensure_ascii=False)
    return 0


if __name__ == '__main__':
    sys.exit(main())
