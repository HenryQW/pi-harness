import { isActionName, opArgs } from "./bridge.mjs";

// The program runs on the selected Mac. Input is data, never shell or Perl code.
const program = String.raw`
use strict;
use warnings;
use JSON::PP;
use Fcntl qw(:mode);
use Errno qw(ENOENT);
use Cwd qw(realpath);
use Socket qw(AF_INET6 inet_pton);
use Encode qw(encode);
$SIG{__WARN__} = sub {};
$SIG{PIPE} = 'IGNORE';
my $input = decode_json(pack('H*', '__INPUT__'));
my $json = JSON::PP->new->utf8->canonical;
my $limit = 1024 * 1024;
# Only these fixed policy issue codes may cross the Mac boundary on failure.
my $policy_issue;

sub fail { die "operation failed\n" }
sub run_capture {
    my (@command) = @_;
    my $pid = open(my $out, '-|');
    defined($pid) or fail();
    if (!$pid) {
        open(STDERR, '>', '/dev/null') or exit 1;
        exec { $command[0] } @command;
        exit 1;
    }
    my $data = '';
    while (1) {
        my $n = sysread($out, my $chunk, 8192);
        defined($n) or fail();
        last unless $n;
        $data .= $chunk;
        if (length($data) > $limit) { kill 9, $pid; close($out); fail() }
    }
    close($out) or fail();
    return $data;
}
sub native_op {
    for my $candidate ('/opt/homebrew/bin/op', '/usr/local/bin/op', '/usr/bin/op', '/bin/op') {
        next unless -f $candidate && -x $candidate;
        my $op = realpath($candidate);
        next unless defined($op);
        my @parts = split('/', $op);
        my @paths = ('/');
        my $path = '';
        for my $part (grep { length } @parts) { $path .= '/' . $part; push @paths, $path }
        my $trusted = eval {
            for my $i (0 .. $#paths) {
                my @s = lstat($paths[$i]);
                fail() unless @s && ($i == $#paths ? S_ISREG($s[2]) : S_ISDIR($s[2]));
                # Homebrew installs signed casks under the desktop login and Mac administrator group.
                fail() unless ($s[4] == 0 || $s[4] == $<) && !($s[2] & 0002);
                fail() if ($s[2] & 0020) && (getgrgid($s[5]) // '') ne 'admin';
                my $acl = run_capture('/bin/ls', '-dle', $paths[$i]);
                fail() if $acl =~ /^\s*\d+:/m;
            }
            1;
        };
        next unless $trusted;
        run_capture('/usr/bin/codesign', '--verify', '--strict', '-R=anchor apple generic and identifier "com.1password.op" and certificate leaf[subject.OU] = "2BUA8C4S2C"', $op);
        return $op;
    }
    fail();
}
sub is_string {
    my ($value) = @_;
    return 0 if !defined($value) || ref($value);
    return $json->encode($value) =~ /^"/;
}
sub js_string {
    my ($value) = @_;
    return '' unless defined($value);
    return $$value ? 'true' : 'false' if JSON::PP::is_bool($value);
    return '[object Object]' if ref($value) eq 'HASH';
    return join(',', map { js_string($_) } @$value) if ref($value) eq 'ARRAY';
    return "$value";
}
sub protected_file {
    $policy_issue = 'access';
    my @paths = ('/', '/Library', '/Library/Application Support', '/Library/Application Support/pi-1password', '/Library/Application Support/pi-1password/actions.json');
    for my $i (0 .. $#paths) {
        my @s = lstat($paths[$i]);
        if (!@s) { return undef if $! == ENOENT; fail() }
        my $file = $i == $#paths;
        fail() unless ($file ? S_ISREG($s[2]) && $s[3] == 1 : S_ISDIR($s[2]));
        fail() unless $s[4] == 0 && !($s[2] & 0022);
        my $acl = run_capture('/bin/ls', '-dle', $paths[$i]);
        fail() if $acl =~ /^\s*\d+:/m;
    }
    open(my $fh, '<', $paths[-1]) or fail();
    binmode($fh);
    my $data = '';
    while (1) {
        my $n = read($fh, my $chunk, 8192);
        defined($n) or fail();
        last unless $n;
        $data .= $chunk;
        fail() if length($data) > $limit;
    }
    close($fh) or fail();
    $policy_issue = 'json';
    my $grants = decode_json($data);
    fail() unless ref($grants) eq 'HASH';
    return $grants;
}
sub text_value {
    my ($s) = @_;
    return is_string($s) && length($s) && length(encode('UTF-8', $s)) <= 1024 && $s !~ /^\s|\s$/ && $s !~ /[\p{C}]/;
}
sub valid_grant {
    my ($g) = @_;
    $policy_issue = 'fields';
    return 0 unless ref($g) eq 'HASH';
    for my $key (qw(account reference header url)) {
        $policy_issue = $key;
        return 0 unless text_value($g->{$key});
    }
    $policy_issue = 'fields';
    return 0 unless keys(%$g) == 4;
    $policy_issue = 'reference';
    return 0 unless $g->{reference} =~ m{\Aop://[^/?#]+/[^/?#]+/(?:[^/?#]+/)?[^/?#]+\z};
    $policy_issue = 'header';
    return 0 unless $g->{header} eq 'bearer' || $g->{header} eq 'x-api-key';
    $policy_issue = 'url';
    return 0 unless $g->{url} =~ m{\Ahttps://(\[[A-Fa-f0-9:.]+\]|[A-Za-z0-9][A-Za-z0-9.-]*)(?::([0-9]{1,5}))?([/?](?:[A-Za-z0-9._~!\$&'()*+,;=:@/?-]|%[A-Fa-f0-9]{2})*)?\z};
    my ($host, $port, $suffix) = ($1, $2, $3 // '');
    return 0 if defined($port) && (!$port || $port > 65535);
    if ($host =~ /^\[(.*)\]$/) {
        return 0 unless inet_pton(AF_INET6, $1);
    } else {
        return 0 if length($host) > 253 || $host =~ /\.\.|(?:\A|\.)-|-(?:\.|\z)/;
        my @labels = split /\./, $host;
        return 0 if grep { length($_) > 63 } @labels;
        if ($labels[-1] =~ /^(?:[0-9]+|0x[0-9a-f]*)$/i) {
            return 0 unless @labels == 4 && !grep { !/\A(?:0|[1-9][0-9]{0,2})\z/ || $_ > 255 } @labels;
        }
    }
    my ($path) = split /\?/, $suffix, 2;
    return 0 if ($path // '') =~ m{(?:\A|/)(?:\.|%2e){1,2}(?:/|\z)}i;
    return 1;
}
sub perform_action {
    my ($grant) = @_;
    my $op = native_op();
    my $value = run_capture($op, 'read', '--no-newline', $grant->{reference}, '--account=' . $grant->{account});
    fail() unless length($value) <= 4096 && $value =~ /\A[\x21-\x7e]+\z/;
    my $header = $grant->{header} eq 'bearer' ? 'Authorization: Bearer ' : 'X-API-Key: ';
    $value =~ s/([\\"])/\\$1/g;
    pipe(my $config_read, my $config_write) or fail();
    pipe(my $status_read, my $status_write) or fail();
    my $pid = fork();
    defined($pid) or fail();
    if (!$pid) {
        close($config_write); close($status_read);
        open(STDIN, '<&', $config_read) or exit 1;
        open(STDOUT, '>&', $status_write) or exit 1;
        open(STDERR, '>', '/dev/null') or exit 1;
        exec '/usr/bin/curl', '-q', '--config', '-', '--proto', '=https', '--noproxy', '*', '--max-redirs', '0', '--globoff', '--path-as-is', '--no-buffer', '--silent', '--output', '/dev/null', '--dump-header', '-', '--max-time', '60', '--url', $grant->{url};
        exit 1;
    }
    close($config_read); close($status_write);
    my $written = print $config_write 'header = "', $header, $value, "\"\n";
    my $closed = close($config_write);
    $written &&= $closed;
    # curl flushes each received header. Stop after the final status, even for streaming bodies.
    my $status = 0;
    while (my $line = <$status_read>) {
        next unless $line =~ m{\AHTTP/[0-9.]+ ([0-9]{3})(?:\s|$)};
        $status = $1;
        last if $status >= 200;
    }
    close($status_read);
    kill 'KILL', $pid if $status >= 200;
    waitpid($pid, 0);
    fail() unless $written && $status >= 200 && $status < 300;
}
my $result = eval {
    if ($input->{kind} eq 'list') {
        my $op = native_op();
        my $rows = decode_json(run_capture($op, @{$input->{args}}));
        fail() unless ref($rows) eq 'ARRAY';
        my @result;
        for my $row (@$rows) {
            fail() unless ref($row) eq 'HASH' && is_string($row->{id});
            if ($input->{operation} eq 'vaults') {
                push @result, { id => $row->{id}, name => js_string($row->{name}) };
            } else {
                my $vault = ref($row->{vault}) eq 'HASH' ? $row->{vault} : {};
                push @result, { id => $row->{id}, title => js_string($row->{title}), category => js_string($row->{category}), vault => { id => js_string($vault->{id}), name => js_string($vault->{name}) } };
            }
        }
        +{ result => \@result };
    } else {
        my $grants = protected_file();
        $grants = {} unless defined($grants);
        fail() unless ref($grants) eq 'HASH';
        for my $name (sort keys %$grants) {
            $policy_issue = 'name';
            fail() unless $name =~ /\A[a-z][a-z0-9-]{0,63}\z/ && valid_grant($grants->{$name});
        }
        undef $policy_issue;
        if (!defined($input->{action})) { +{ actions => [sort keys %$grants] } }
        else {
            fail() unless exists $grants->{$input->{action}};
            perform_action($grants->{$input->{action}});
            +{ completed => JSON::PP::true };
        }
    }
};
if ($@) { print $json->encode({ error => $policy_issue // 'The 1Password operation failed.' }), "\n"; exit 0 }
print $json->encode($result), "\n";
`;

function script(input: object): string {
	const data = Buffer.from(JSON.stringify(input)).toString("hex");
	const source = program.replace("__INPUT__", data).replaceAll("'", "'\\''");
	return `/usr/bin/env -i HOME="$HOME" USER="$USER" LOGNAME="$LOGNAME" PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin OP_BIOMETRIC_UNLOCK_ENABLED=true /usr/bin/perl -e '${source}'`;
}

export function listScript(input: { operation: string; account?: string; vault?: string }): string {
	return script({ kind: "list", operation: input.operation, args: opArgs(input) });
}

export function actionsScript(action?: string): string {
	if (action !== undefined && !isActionName(action)) throw new Error("Send only an approved 1Password action name.");
	return script({ kind: "actions", action });
}
