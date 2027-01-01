package co.huggingface.agentmanager;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(SpacePlugin.class);
        super.onCreate(savedInstanceState);
    }
}
