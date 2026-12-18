import { RoutePatch, routerHook } from "@decky/api";
import { Mountable } from "./System";
import { cloneElement, createElement, isValidElement, ReactElement, ReactNode } from "react";
import { SteamAppOverview } from "./SteamTypes";

export interface AppPagePatchHooks
{
	patchSectionsSet(cacheKey: object | undefined, source: Set<string>, overview: SteamAppOverview | undefined): Set<string>;
	onAppDetailsSectionsDiscovered?: (proto: any) => void;
	onAppDetailsViewWrapped?: () => void;
}

function routePatch(path: string, patch: RoutePatch): Mountable
{
	return {
		mount()
		{
			routerHook.addPatch(path, patch);
		},
		unMount()
		{
			routerHook.removePatch(path, patch);
		}
	};
}

function isReactComponentType(value: unknown): value is object
{
	return typeof value === "function" || (typeof value === "object" && value !== null && "$$typeof" in value);
}

export function patchAppPage(hooks: AppPagePatchHooks): Mountable
{
	const wrappedRenderFuncs = new WeakMap<Function, Function>();
	const wrappedDetailsViews = new WeakMap<object, Function>();
	const wrappedChildrenFns = new WeakMap<Function, Function>();

	function getWrappedDetailsView(originalView: any): any
	{
		if (!isReactComponentType(originalView))
		{
			return originalView;
		}
		let wrapped = wrappedDetailsViews.get(originalView);
		if (!wrapped)
		{
			wrapped = function EmuchievementsAppDetailsView(viewProps: any)
			{
				if (viewProps?.parentComponent && typeof viewProps.parentComponent.GetSections === "function")
				{
					const proto = Object.getPrototypeOf(viewProps.parentComponent);
					if (proto && typeof proto.GetSections === "function")
					{
						hooks.onAppDetailsSectionsDiscovered?.(proto);
					}
				}

				let nextProps = viewProps;
				const overview: SteamAppOverview | undefined = viewProps?.overview;
				const setSections = viewProps?.setSections;
				if (overview?.app_type === 1073741824 && setSections instanceof Set)
				{
					const patched = hooks.patchSectionsSet(
						viewProps.parentComponent ?? overview,
						setSections,
						overview
					);
					if (patched !== setSections)
					{
						nextProps = { ...viewProps, setSections: patched };
					}
				}

				return createElement(originalView as any, nextProps);
			};
			wrappedDetailsViews.set(originalView, wrapped);
			hooks.onAppDetailsViewWrapped?.();
		}
		return wrapped;
	}

	function getWrappedRenderFunc(origRenderFunc: Function): Function
	{
		let wrapped = wrappedRenderFuncs.get(origRenderFunc);
		if (!wrapped)
		{
			wrapped = function (...args: any[])
			{
				const res = origRenderFunc(...args);
				if (isValidElement(res) && res.props && typeof res.props === "object" && "value" in (res.props as Record<string, unknown>))
				{
					const originalView = (res.props as Record<string, any>).value;
					const wrappedView = getWrappedDetailsView(originalView);
					if (wrappedView !== originalView)
					{
						return cloneElement(res as ReactElement<any>, { value: wrappedView });
					}
				}
				return res;
			};
			wrappedRenderFuncs.set(origRenderFunc, wrapped);
		}
		return wrapped;
	}

	function cloneWithWrappedRenderFunc(node: ReactNode): ReactNode
	{
		if (!isValidElement(node))
		{
			return node;
		}
		const elProps = node.props as Record<string, any> | null | undefined;
		if (typeof elProps?.renderFunc === "function")
		{
			return cloneElement(node as ReactElement<any>, {
				renderFunc: getWrappedRenderFunc(elProps.renderFunc)
			});
		}
		if (elProps && "children" in elProps && elProps.children != null)
		{
			if (Array.isArray(elProps.children))
			{
				let changed = false;
				const nextChildren = elProps.children.map((child: ReactNode) =>
				{
					const nextChild = cloneWithWrappedRenderFunc(child);
					if (nextChild !== child) changed = true;
					return nextChild;
				});
				if (changed)
				{
					return cloneElement(node as ReactElement<any>, undefined, ...nextChildren);
				}
			} else if (isValidElement(elProps.children))
			{
				const nextChild = cloneWithWrappedRenderFunc(elProps.children);
				if (nextChild !== elProps.children)
				{
					return cloneElement(node as ReactElement<any>, undefined, nextChild);
				}
			}
		}
		return node;
	}

	function getWrappedChildrenFn(origChildrenFn: Function): Function
	{
		let wrapped = wrappedChildrenFns.get(origChildrenFn);
		if (!wrapped)
		{
			wrapped = function (...args: any[])
			{
				return cloneWithWrappedRenderFunc(origChildrenFn(...args));
			};
			wrappedChildrenFns.set(origChildrenFn, wrapped);
		}
		return wrapped;
	}

	return routePatch("/library/app/:appid", (props: any) =>
	{
		if (!props || !props.children)
		{
			return props;
		}
		if (typeof props.children === "function")
		{
			return { ...props, children: getWrappedChildrenFn(props.children) };
		}
		const nextChildren = cloneWithWrappedRenderFunc(props.children);
		if (nextChildren !== props.children)
		{
			return { ...props, children: nextChildren };
		}
		return props;
	});
}
