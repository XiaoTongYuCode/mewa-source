import Select, { type SelectProps } from 'antd/es/select';

/** Keep dropdowns inside their dialog so modal focus management includes the options. */
export function FilledSelect<Value = string>({ className, ...props }: SelectProps<Value>) {
  return <Select<Value>
    {...props}
    variant="filled"
    className={`mewa-select${className ? ` ${className}` : ''}`}
    getPopupContainer={(trigger: HTMLElement) => trigger.closest<HTMLElement>('[role="dialog"]') ?? trigger.parentElement!}
  />;
}
