package app.daymark.budget;

import java.io.IOException;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.URI;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

final class RecoveryAddresses {
    static final int MAX_ALTERNATES = 6;
    private static final Pattern LOCAL_PC = Pattern.compile("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.local");

    interface Resolver { InetAddress[] resolve(String absoluteLabel) throws IOException; }

    static String localLabel(String value) {
        String normalized = value == null ? "" : value.toLowerCase(Locale.ROOT);
        return LOCAL_PC.matcher(normalized).matches() ? normalized : "";
    }

    // Only use the machine name and interface addresses advertised by the pinned,
    // authenticated Windows host. Resolve once and connect to a validated numeric
    // result, never the name. The paired certificate remains necessary at every IP.
    static List<String> candidates(String original, String trustedLabel, List<String> cached, Resolver resolver) {
        URI previous = URI.create(HostTransport.checkedOrigin(original));
        Set<String> addresses = new LinkedHashSet<>();
        String label = localLabel(trustedLabel);
        if (!label.isEmpty()) {
            try {
                List<String> resolved = new ArrayList<>();
                for (InetAddress answer : resolver.resolve(label + ".")) {
                    if (!(answer instanceof Inet4Address)) continue;
                    if (!HostTransport.isPrivateIPv4(answer.getHostAddress())) {
                        resolved.clear();
                        break;
                    }
                    resolved.add(answer.getHostAddress());
                }
                addresses.addAll(resolved);
            } catch (IOException ignored) { /* Stored interfaces remain usable without mDNS. */ }
        }
        for (String candidate : cached) {
            if (HostTransport.isPrivateIPv4(candidate)) addresses.add(candidate);
        }
        addresses.remove(previous.getHost());
        List<String> origins = new ArrayList<>();
        String port = previous.getPort() < 0 ? "" : ":" + previous.getPort();
        for (String candidate : addresses) {
            origins.add("https://" + candidate + port);
            if (origins.size() == MAX_ALTERNATES) break;
        }
        return origins;
    }
}
