import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useId } from "react";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { TRACKERS, type Destination, type Target } from "@/lib/trackers";
import { getDestinations } from "@/lib/trackers.functions";

export function useDestinations(target: Target) {
  const load = useServerFn(getDestinations);
  return useQuery({
    queryKey: ["destinations", target],
    queryFn: () => load({ data: { target } }),
    staleTime: 5 * 60_000,
  });
}

/** Chooses the repository or team that issues go to. */
export function DestinationPicker({
  target,
  label,
  value,
  inSettings = false,
  onChange,
}: {
  target: Target;
  label: string;
  value: string;
  inSettings?: boolean;
  onChange: (destination: Destination) => void;
}) {
  const id = useId();
  const { data, isPending, isFetching, refetch } = useDestinations(target);
  const { service, place } = TRACKERS[target];

  if (isPending) {
    return <p className="text-sm text-muted-foreground">Loading from {service}…</p>;
  }
  if (data?.status === "key") {
    return (
      <p role="alert" className="text-sm text-destructive">
        {service} no longer accepts your key.{" "}
        {inSettings ? (
          "Replace it to keep sending issues."
        ) : (
          <Link to="/settings" className="underline underline-offset-4">
            Replace it in Settings
          </Link>
        )}
      </p>
    );
  }
  if (data?.status !== "ok") {
    return (
      <p role="alert" className="text-sm">
        {data?.status === "access"
          ? `Your ${service} key can't list any ${place}.`
          : `${service} didn't answer.`}{" "}
        <button
          type="button"
          className="cursor-pointer underline underline-offset-4"
          disabled={isFetching}
          onClick={() => refetch()}
        >
          Try again
        </button>
      </p>
    );
  }
  if (data.destinations.length === 0) {
    return (
      <p className="text-sm">
        Your {service} key doesn't give access to any {place}.
      </p>
    );
  }
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Select
        value={data.destinations.some((item) => item.id === value) ? value : ""}
        onValueChange={(next) => {
          const chosen = data.destinations.find((item) => item.id === next);
          if (chosen) onChange(chosen);
        }}
      >
        <SelectTrigger id={id}>
          <SelectValue placeholder={`Choose a ${place}`} />
        </SelectTrigger>
        <SelectContent>
          {data.destinations.map((item) => (
            <SelectItem key={item.id} value={item.id}>
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
