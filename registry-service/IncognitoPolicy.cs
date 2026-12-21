using System.Text.RegularExpressions;
using Microsoft.Win32;

namespace LanUrlReview.RegistryService;

public enum PolicyScope { User, Machine }

public sealed class PolicyException(int status, string message) : Exception(message)
{
    public int Status { get; } = status;
}

/// <summary>
/// Reads and writes the browser private-mode policies. Every registry location this class can
/// touch is in <see cref="Allowlist"/>; nothing from a request becomes part of a registry path
/// except a SID, and only after it is matched against the machine's own profile list.
/// </summary>
public static class IncognitoPolicy
{
    private sealed record PolicyValue(string Browser, string SubKey, string Name, int DisabledValue, bool IsPrivateMode);

    private static readonly PolicyValue[] Allowlist =
    [
        new("chrome", @"SOFTWARE\Policies\Google\Chrome", "IncognitoModeAvailability", 1, true),
        new("chrome", @"SOFTWARE\Policies\Google\Chrome", "BrowserGuestModeEnabled", 0, false),
        new("edge", @"SOFTWARE\Policies\Microsoft\Edge", "InPrivateModeAvailability", 1, true),
        new("edge", @"SOFTWARE\Policies\Microsoft\Edge", "BrowserGuestModeEnabled", 0, false),
    ];

    public static object Read(PolicyScope scope, string? user)
    {
        var target = scope == PolicyScope.User ? UserProfiles.Resolve(user) : null;
        using var machineRoot = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
        var machine = ReadValues(machineRoot);
        var result = new Dictionary<string, object?>
        {
            ["scope"] = scope == PolicyScope.User ? "user" : "machine",
            ["machinePolicy"] = machine,
        };
        if (target is null)
        {
            result["disabled"] = machine.Disabled;
            result["effectiveDisabled"] = machine.Disabled;
            return result;
        }
        result["user"] = target.Name;
        result["sid"] = target.Sid;
        using var hive = OpenUserHive(target, writable: false);
        var userState = ReadValues(hive);
        result["userPolicy"] = userState;
        result["disabled"] = userState.Disabled;
        // Machine (HKLM) policy wins over the per-user one.
        result["effectiveDisabled"] = machine.Disabled || userState.Disabled;
        result["machineOverrides"] = machine.Disabled && !userState.Disabled;
        return result;
    }

    public static object Write(PolicyScope scope, string? user, bool disabled)
    {
        if (scope == PolicyScope.Machine)
        {
            using var root = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
            Apply(root, disabled);
            if (ReadValues(root).Disabled != disabled) throw new PolicyException(500, "policy did not read back as written");
        }
        else
        {
            var target = UserProfiles.Resolve(user);
            using var hive = OpenUserHive(target, writable: true);
            Apply(hive, disabled);
            if (ReadValues(hive).Disabled != disabled) throw new PolicyException(500, "policy did not read back as written");
        }
        return Read(scope, user);
    }

    private static RegistryKey OpenUserHive(UserProfile target, bool writable)
    {
        using var users = RegistryKey.OpenBaseKey(RegistryHive.Users, RegistryView.Registry64);
        return users.OpenSubKey(target.Sid, writable)
            ?? throw new PolicyException(409,
                $"{target.Name} is not signed in, so their per-user settings cannot be changed now. Sign them in (a locked session is fine) or use the whole-machine scope.");
    }

    private static void Apply(RegistryKey root, bool disabled)
    {
        foreach (var v in Allowlist)
        {
            if (disabled)
            {
                using var key = root.CreateSubKey(v.SubKey, writable: true);
                key.SetValue(v.Name, v.DisabledValue, RegistryValueKind.DWord);
            }
            else
            {
                using var key = root.OpenSubKey(v.SubKey, writable: true);
                key?.DeleteValue(v.Name, throwOnMissingValue: false);
            }
        }
    }

    public sealed record BrowserState(bool PrivateModeDisabled, bool GuestModeDisabled);
    public sealed record ScopeState(bool Disabled, Dictionary<string, BrowserState> Browsers);

    private static ScopeState ReadValues(RegistryKey root)
    {
        var browsers = new Dictionary<string, BrowserState>();
        foreach (var group in Allowlist.GroupBy(v => v.Browser))
        {
            bool privateOff = false, guestOff = false;
            foreach (var v in group)
            {
                using var key = root.OpenSubKey(v.SubKey, writable: false);
                bool set = key?.GetValue(v.Name) is int i && i == v.DisabledValue;
                if (v.IsPrivateMode) privateOff = set; else guestOff = set;
            }
            browsers[group.Key] = new BrowserState(privateOff, guestOff);
        }
        // "Disabled" means private mode is off in every supported browser.
        return new ScopeState(browsers.Values.All(b => b.PrivateModeDisabled), browsers);
    }
}

public sealed record UserProfile(string Name, string Sid, string? ProfileFolder, bool HiveLoaded);

public static partial class UserProfiles
{
    [GeneratedRegex(@"^S-1-5-21(-\d+){4}$")]
    private static partial Regex LocalUserSid();

    public static List<UserProfile> List()
    {
        var list = new List<UserProfile>();
        using var hklm = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
        using var profiles = hklm.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList");
        using var users = RegistryKey.OpenBaseKey(RegistryHive.Users, RegistryView.Registry64);
        if (profiles is null) return list;
        var loaded = new HashSet<string>(users.GetSubKeyNames(), StringComparer.OrdinalIgnoreCase);
        foreach (var sid in profiles.GetSubKeyNames().Where(s => LocalUserSid().IsMatch(s)))
        {
            using var pk = profiles.OpenSubKey(sid);
            string? folder = (pk?.GetValue("ProfileImagePath") as string) is { } path ? Path.GetFileName(path) : null;
            string name;
            try
            {
                var account = new System.Security.Principal.SecurityIdentifier(sid)
                    .Translate(typeof(System.Security.Principal.NTAccount)).Value;
                name = account.Contains('\\') ? account[(account.IndexOf('\\') + 1)..] : account;
            }
            catch (System.Security.Principal.IdentityNotMappedException)
            {
                continue; // deleted account with a leftover profile
            }
            list.Add(new UserProfile(name, sid, folder, loaded.Contains(sid)));
        }
        return list;
    }

    /// <summary>Maps a user name (as the native host reports it) to a profile on this machine.</summary>
    public static UserProfile Resolve(string? user)
    {
        if (string.IsNullOrWhiteSpace(user) || user.Length > 104) throw new PolicyException(400, "user is required");
        var all = List();
        return all.FirstOrDefault(u => string.Equals(u.Name, user, StringComparison.OrdinalIgnoreCase))
            ?? all.FirstOrDefault(u => string.Equals(u.ProfileFolder, user, StringComparison.OrdinalIgnoreCase))
            ?? throw new PolicyException(404, "no local profile for that user on this machine");
    }
}
