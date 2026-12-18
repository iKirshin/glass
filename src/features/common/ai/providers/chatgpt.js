const { FALLBACK } = require('../../services/chatgptPlan');

function buildRequest(model, messages) {
    const instructions = messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
    const input = messages.filter(m => m.role !== 'system').map(({ role, content }) => ({
        role, content: typeof content === 'string' ? content : content.map(part => {
            if (part.type === 'text') return { type: 'input_text', text: part.text };
            if (part.type === 'image_url') return { type: 'input_image', image_url: part.image_url.url };
            throw Error('Unsupported ChatGPT input.');
        }),
    }));
    return { model, instructions, input, store: false, stream: true,
        ...(/^gpt-[56]/.test(model) && { reasoning: { effort: 'low' } }) };
}

// The Ask renderer consumes Chat Completions chunks. Only relay visible output.
async function* deltas(body) {
    let pending = '', received = false;
    for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
        const lines = (pending + chunk).split('\n');
        pending = lines.pop();
        for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (!data || data === '[DONE]') continue;
            let event;
            try { event = JSON.parse(data); } catch { throw Error('Malformed ChatGPT stream.'); }
            if (event.type === 'response.completed') {
                if (!received) throw Error('ChatGPT returned no text.');
                return;
            }
            if (['error','response.failed','response.incomplete'].includes(event.type)) {
                throw Error('ChatGPT could not finish this answer. Check usage and try again.');
            }
            if (['response.output_text.delta','response.refusal.delta'].includes(event.type) && event.delta) {
                received = true;
                yield event.delta;
            }
        }
    }
    throw Error('ChatGPT stream interrupted.');
}

function createLLM({ plan, model }) {
    return { async chat(messages) {
        const response = await plan.request('/responses', buildRequest(model, messages));
        let content = '';
        for await (const text of deltas(response.body)) content += text;
        return { content };
    } };
}

function createStreamingLLM({ plan, model, signal, onFallback }) {
    return { async streamChat(messages) {
        const selected = plan.status().fallback;
        let response;
        try {
            response = await plan.request('/responses', buildRequest(model, messages), signal);
        } catch (error) {
            const status = plan.status();
            if (!error.fallback || !selected || selected !== status.fallback ||
                !status.connected || !status.enabled || signal?.aborted) throw error;
            const { api_key: apiKey } = await require('../../repositories/providerSettings').getByProvider(selected) || {};
            if (!apiKey || signal?.aborted || plan.status().fallback !== selected) throw error;
            const target = FALLBACK[selected];
            onFallback?.(target);
            return require('../factory').createStreamingLLM(selected, { model: target, apiKey, maxTokens: 2048 }).streamChat(messages);
        }
        const tokens = deltas(response.body);
        const encoder = new TextEncoder();
        return new Response(new ReadableStream({
            async pull(controller) {
                const { done, value } = await tokens.next();
                if (done) return controller.close();
                const data = JSON.stringify({ choices: [{ delta: { content: value } }] });
                controller.enqueue(encoder.encode('data: ' + data + '\n\n'));
            },
            cancel: () => tokens.return(),
        }));
    } };
}

module.exports = { createLLM, createStreamingLLM, buildRequest, deltas };
