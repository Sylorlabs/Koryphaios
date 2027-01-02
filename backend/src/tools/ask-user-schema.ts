/** Shared by the manager tool, CLI bridge catalog and SDK adapters. */
export const ASK_USER_DESCRIPTION =
  "Ask the user a question and wait for their answer. Offer 2-4 short choices, recommendation first. The UI includes a custom response, so omit 'Other'. Questions and labels support chat Markdown. For a visual decision, show each candidate as {label, previewHtml}, for example three UI mockups with separate answer buttons. Use compact responsive HTML fragments with transparent backgrounds and theme variables like var(--color-accent). Use CSS interactions or <details> for demos. Scripts, form submissions and external assets are blocked. Only the chosen label is returned.";

export const ASK_USER_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    question: { type: 'string', description: 'The question to ask the user' },
    options: {
      type: 'array',
      items: {
        anyOf: [
          { type: 'string' },
          {
            type: 'object',
            properties: {
              label: { type: 'string', description: 'Short, distinct answer button label' },
              previewHtml: {
                type: 'string',
                description: 'Scriptless HTML/CSS demo above the button',
              },
            },
            required: ['label'],
          },
        ],
      },
      description: '2-4 choices, recommended first',
    },
  },
  required: ['question'],
};
