// The renderer only receives public account status, never OAuth credentials.
export function observePlan(view) {
    if (!window.api?.plan) return;
    view.stopPlan = window.api.plan.subscribe(state => { view.plan = state; });
    changePlan(view, 'status');
}

export async function changePlan(view, action, value) {
    try {
        view.plan = await window.api.plan.command(action, value);
    } catch {
        view.plan = { ...view.plan, error: 'Unable to reach ChatGPT settings.' };
    }
}
