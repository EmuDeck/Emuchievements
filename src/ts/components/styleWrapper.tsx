import { ButtonItem } from "@decky/ui";
import { CSSProperties, FC } from "react";

export type PropsWithStyles<P> = P & {
    style?: CSSProperties;
};

export type StyledComponent<P> = FC<PropsWithStyles<P>>;

export const wrapStyled = <P extends {}>(WrappedComponent: FC<P>, defaultStyle: CSSProperties = {}, defaultProps: Partial<P> = {}): StyledComponent<P> => (props) =>
{
    const { children, style } = props;
    return <WrappedComponent {...defaultProps} {...props}>
        <div style={{
            ...defaultStyle,
            ...style
        }} className={`WrappedComponent_${WrappedComponent.name}_debug`}>
            {children}
        </div>
    </WrappedComponent>;
};


export const StyledButtonItem = wrapStyled(ButtonItem, {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "8px",
    width: "100%",
    boxSizing: "border-box",
    whiteSpace: "nowrap"
}, { layout: "below" });
