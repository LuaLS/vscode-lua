import * as path from 'node:path';
import { readFileSync } from 'node:fs';

const cache = new Map<string, Record<string, string>>();

function load(suffix: string) {
    const file = path.resolve(__dirname, '../../..', 'package.nls' + suffix + '.json');
    const messages: Record<string, string> = JSON.parse(readFileSync(file, 'utf8'));
    return Object.fromEntries(Object.entries(messages).filter(([key]) => key.startsWith('ui.')));
}

export function uiMessages(language: string): Record<string, string> {
    const [lang, region] = language.toLowerCase().replaceAll('_', '-').split('-');
    const suffix = lang === 'zh' ? (['tw', 'hk', 'mo', 'hant'].includes(region) ? '.zh-tw' : '.zh-cn')
        : lang === 'ja' ? '.ja-jp' : lang === 'es' ? '.es-419' : lang === 'pt' ? '.pt-br' : '';
    const cached = cache.get(suffix);
    if (cached) return cached;
    const messages = suffix ? { ...uiMessages('en'), ...load(suffix) } : load('');
    cache.set(suffix, messages);
    return messages;
}

export function localizer(language: string) {
    const messages = uiMessages(language);
    return (key: string, value?: string) => {
        const text = messages[key] ?? key;
        return value === undefined ? text : text.replace('{}', () => value);
    };
}
